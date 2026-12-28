import { randomUUID } from "node:crypto";
import { correlationFields, type IdentityContext, type JsonValue, type MemorySpace, type RunCorrelation } from "@jarvis/contracts";
import { googleAccountFromEnv, isUnconfirmedOutcomeReason, requireGoogleAccount, type ToolGateway } from "@jarvis/tool-gateway";
import { extractEmailAddress, extractMatchCandidateEmails, splitAddressList, type BusinessService } from "@jarvis/business";
import type { SupportService } from "./service.ts";
import type { EntityResolutionState, SupportTicket, SupportTicketEvent } from "./types.ts";

/**
 * UA-3 Native Support Core (D-66) §7: Gmail-ingress via den EKSISTERENDE
 * `GmailTransport` (ToolGateway) - INGEN egen Gmail-klient bygges her.
 * Provider-nøytralt konsept (§6): Gmail-melding -> normalisert
 * `IngestMessageInput` -> `SupportService.ingestMessage()`. Deterministisk
 * routing (§7): en melding blir KUN en ticket hvis den (a) er adressert til
 * en KONFIGURERT support-innboks-adresse, ELLER (b) hoerer til en tråd som
 * ALLEREDE er en ticket - AI er ALDRI eneste port.
 */

export interface GmailIngressStats {
  scanned: number;
  ingested: number;
  ignored_not_support: number;
  unmatched: number;
  ambiguous: number;
  error?: string;
}

interface GmailMessage {
  id?: string;
  thread?: string;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  at?: string;
  /** `"true"` når leverandøren har merket meldingen som sendt fra kontoen (SENT-etiketten, satt av transporten); ellers innkommende. */
  sent?: string;
}

/**
 * Re-review LOW 6 (FINNES PÅ main, ikke WP-K): nøkkelen for det NØSTEDE `email.send`-kallet (klasse D) i `SupportEmailService.reply()`.
 * Produksjon kjører `classDPipeline.enforce: true`, og da NEKTES et klasse D-kall uten `idempotency_key` (`class_d_idempotency_key_required`) - hver ekte `support.reply` sendte derfor ingenting.
 * Nøkkelen er DETERMINISTISK (aldri tilfeldig: det ville brutt idempotensen) og avledet av det LOGISKE svaret: ticket + kallerens egen `idempotency_key` (parameteren til `support.reply`).
 * Den har eget navnerom (`support-reply:`) fordi ledgeren (`tool_executions`) er nøklet på (tenant, nøkkel) UTEN verktøy: brukte vi kallerens rå nøkkel, ville et ytre `support.reply`-kall som bruker
 * samme streng som sin egen ledger-nøkkel kollidert med sin egen reserverte rad (`execution_in_flight_or_outcome_unknown`). Ticket-id-er er `sup-tk-<uuid>` (ingen kolon), så formen er entydig.
 * Nøkkelen er bevisst uavhengig av mottaker/emne/tekst: samme kallernøkkel = én utsendelse, også når en modell omformulerer teksten i en retry etter et tidsavbrudd (ellers ville en retry sendt en ny e-post).
 */
export function replySendIdempotencyKey(ticketId: string, replyKey: string): string {
  return `support-reply:${ticketId}:${replyKey}`;
}

/**
 * Delta-review L-4 (eksisterende feil, ikke fra WP-K-deltaen): `source_message_id` for den REGISTRERTE svar-hendelsen. Den var `reply:<kallernøkkel>` UTEN ticket, men hendelsesoppslaget (`findEventBySourceMessage`) og
 * ingest-dedupen er nøklet på (tenant, kildetype, kildeinstans, `source_message_id`) - og alle Gmail-tickets i samme konto deler kildetype og instans. Samme kallernøkkel på en ANDRE ticket traff derfor hendelsen til den første:
 * `reply()` ga `sent: true` (`ok: true`) uten at noe ble sendt - en stille drop. Nå scopet på ticket (`reply:<ticket_id>:<nøkkel>`; ticket-id-er er `sup-tk-<uuid>` uten kolon, så formen er entydig), akkurat som nøkkelen
 * for det nøstede sendekallet (`replySendIdempotencyKey`). Et identisk gjentatt svar på SAMME ticket slås fortsatt opp og sendes ikke på nytt. Hendelser registrert før denne endringen bruker den gamle uscopede formen og gjenkjennes
 * ikke (ingen finnes i produksjon: `support.reply` sendte aldri noe under håndhevet klasse D før LOW 6-fiksen).
 */
export function replyEventSourceMessageId(ticketId: string, replyKey: string): string {
  return `reply:${ticketId}:${replyKey}`;
}

/** WP-SECFIX1 (L3 b): feilkoden når `to` ikke står på saken. Ingen e-post er sendt og ingen hendelse er registrert. */
export const REPLY_RECIPIENT_NOT_ON_TICKET = "support_reply_recipient_not_on_ticket";
/** Kun en ren adresse (ingen visningsnavn, ingen liste): det som sendes er nøyaktig det som sammenlignes. */
const BARE_ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

function sanitizeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 120);
}

export class SupportEmailService {
  constructor(
    private readonly gateway: ToolGateway,
    private readonly business: BusinessService,
    private readonly support: SupportService,
    // WP-SECFIX28 (D-534 d): ingen innebygd standardadresse; uten konto er supportinnboksen AV (`requireGoogleAccount`).
    private readonly accountEmail: string | undefined = googleAccountFromEnv(),
    private readonly supportInboxEmails: string[] = (process.env["JARVIS_SUPPORT_INBOX_EMAILS"] ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  ) {}

  /**
   * §9 i byggeordren: EKSAKT samme MATCHED/UNMATCHED/AMBIGUOUS-mønster som
   * `BusinessEventSyncService` (D-57) - gjenbruker `findContactsByEmail`
   * direkte, ALDRI en egen/duplisert entitetsresolver.
   */
  private async resolveEntity(
    tenantId: string,
    memorySpace: MemorySpace,
    candidateEmails: string[]
  ): Promise<{ state: EntityResolutionState; contact_id: string | null; company_id: string | null }> {
    let firstMatch: { contact_id: string; company_id: string | null } | null = null;
    const distinctCompanyIds = new Set<string | null>();
    for (const email of candidateEmails) {
      const contacts = await this.business.findContactsByEmail(tenantId, memorySpace, email);
      if (contacts.length > 1) return { state: "ambiguous", contact_id: null, company_id: null };
      if (contacts.length === 1) {
        const contact = contacts[0]!;
        firstMatch ??= { contact_id: contact.contact_id, company_id: contact.company_id };
        distinctCompanyIds.add(contact.company_id);
      }
    }
    if (!firstMatch) return { state: "unmatched", contact_id: null, company_id: null };
    if (distinctCompanyIds.size > 1) return { state: "ambiguous", contact_id: null, company_id: null };
    return { state: "matched", contact_id: firstMatch.contact_id, company_id: firstMatch.company_id };
  }

  /**
   * WP-SECFIX1 (L3 b): står adressen allerede på saken? Tillatt er kun (1) e-posten til kontakten saken er koblet til og (2) avsenderen (From) av en innkommende melding i saken, registrert ved innlesing (`metadata.counterpart_email`).
   * To/Cc i en innkommende e-post teller IKKE (en ekstern avsender kan legge til hvem som helst der). Fail-closed: ugyldig form, ingen kontakt, ingen registrert avsender eller en feil under oppslaget gir `false`.
   */
  private async recipientIsOnTicket(tenantId: string, memorySpace: MemorySpace, ticket: SupportTicket, recipient: string): Promise<boolean> {
    if (!BARE_ADDRESS.test(recipient)) return false;
    const wanted = recipient.toLowerCase();
    try {
      if (ticket.contact_id !== null) {
        const contact = await this.business.getContact(tenantId, memorySpace, ticket.contact_id);
        if (contact?.email && contact.email.trim().toLowerCase() === wanted) return true;
      }
      const events = await this.support.listEvents(tenantId, memorySpace, ticket.ticket_id);
      return events.some((e) => e.event_type === "customer_message" && typeof e.metadata?.["counterpart_email"] === "string" && (e.metadata["counterpart_email"] as string).toLowerCase() === wanted);
    } catch {
      return false;
    }
  }

  private isSupportMessage(message: GmailMessage): boolean {
    if (this.supportInboxEmails.length === 0) return false;
    const addresses = [message.to, message.cc]
      .filter((h): h is string => Boolean(h))
      .flatMap((h) => splitAddressList(h))
      .map(extractEmailAddress)
      .filter((a): a is string => a !== null);
    return addresses.some((a) => this.supportInboxEmails.includes(a));
  }

  /**
   * §7/§8: leser Gmail via ToolGateway (SAMME trusted vei som daily brief/
   * business-event-sync), normaliserer og delegerer til `ingestMessage()`.
   * Ikke-support-e-post (§7: "not every arbitrary email becomes a support
   * ticket") ignoreres deterministisk - INGEN ticket opprettes.
   */
  async ingestFromGmail(
    tenantId: string,
    memorySpace: MemorySpace,
    identity: IdentityContext,
    opts: { max?: number; query?: string; correlation?: Partial<RunCorrelation> } = {}
  ): Promise<GmailIngressStats> {
    const stats: GmailIngressStats = { scanned: 0, ingested: 0, ignored_not_support: 0, unmatched: 0, ambiguous: 0 };
    const accountEmail = requireGoogleAccount(this.accountEmail);
    const result = await this.gateway.execute({
      identity, tool_id: "email", action: "list_messages",
      parameters: { max: opts.max ?? 25, ...(opts.query ? { query: opts.query } : {}) },
      // WP-K (JARVIS-054): `person_id: "system"`-kallet bærer jobb-/spor-ID videre til revisjon og policy-journal (tom når kallet ikke kommer fra en planlagt kjøring).
      ...correlationFields(opts.correlation)
    });
    if (!result.ok) throw new Error(result.reason);
    const messages = ((result.data as { messages?: JsonValue[] } | undefined)?.messages ?? []) as GmailMessage[];
    for (const message of messages) {
      stats.scanned++;
      if (!message.id || !message.thread) continue;
      const alreadyTicket = await this.support.hasTicketForThread(tenantId, memorySpace, "gmail", accountEmail, message.thread);
      if (!alreadyTicket && !this.isSupportMessage(message)) {
        stats.ignored_not_support++;
        continue;
      }
      // WP-SECFIX1 fiksrunde 1 (F5): SAMME regel som kontakt-treffene på tidslinjen: innkommende gir kun avsenderen (From) som kandidat, To/Cc gir kun treff for en utgående e-post (leverandørens SENT-signal). En ukjent avsender
      // med en kjent kunde i Cc setter dermed ikke `ticket.contact_id` (da ville kundens e-post regnes som «på saken» for svar).
      const counterparts = extractMatchCandidateEmails(message, accountEmail);
      const resolution = await this.resolveEntity(tenantId, memorySpace, counterparts);
      if (resolution.state === "ambiguous") stats.ambiguous++;
      if (resolution.state === "unmatched") stats.unmatched++;
      const fromAddress = extractEmailAddress(message.from);
      const isFromCustomer = message.sent !== "true" && fromAddress !== null && fromAddress !== accountEmail.toLowerCase();
      await this.support.ingestMessage(tenantId, memorySpace, {
        channel: "email", source_type: "gmail", source_instance_id: accountEmail,
        source_thread_id: message.thread, source_message_id: message.id,
        canonical_uri: `https://mail.google.com/mail/u/0/#all/${message.id}`,
        subject: message.subject || "(uten emne)", summary: `E-post: ${message.subject || "(uten emne)"}`,
        is_from_customer: isFromCustomer,
        // WP-SECFIX1 (L3 b): avsenderen (From) til en innkommende melding er en motpart på saken - kun den, aldri To/Cc.
        ...(isFromCustomer && fromAddress !== null ? { counterpart_email: fromAddress } : {}),
        ...(resolution.company_id !== null ? { company_id: resolution.company_id } : {}),
        ...(resolution.contact_id !== null ? { contact_id: resolution.contact_id } : {}),
        entity_resolution: resolution.state,
        ...(message.at !== undefined ? { occurred_at: message.at } : {})
      });
      stats.ingested++;
    }
    return stats;
  }

  /**
   * §16 i byggeordren: kunde-svar går GJENNOM `ToolGateway`/Policy Gateway
   * (`tool_id:"email", action:"send"`, allerede klasse D med signert
   * godkjenning - SAMME policy som ALL annen utgående e-post, ingen ny
   * unntaksvei innføres her). INGEN SMTP implementeres. Idempotent (§16:
   * "use idempotency") via kallerens `idempotency_key`, gjenbruker den
   * SAMME `ingestMessage()`-mekanismen som ingress (§8) for å registrere
   * svaret som ETT ticket-event, uansett om selve utsendelsen lyktes eller
   * feilet (evidens bevares alltid - aldri stille tapt ved en send-feil).
   * Re-review LOW 6: det nøstede `email.send` bærer en avledet `idempotency_key`
   * (`replySendIdempotencyKey`) - uten den nektet den håndhevede klasse D-pipelinen
   * (produksjon) HVER ekte utsendelse, og ledgeren dekker nå også selve sendingen.
   */
  async reply(
    tenantId: string,
    memorySpace: MemorySpace,
    identity: IdentityContext,
    ticketId: string,
    input: { to: string; subject: string; body: string; idempotency_key: string },
    approval?: unknown
  ): Promise<{ sent: boolean; error?: string; ticket: SupportTicket | null; event: SupportTicketEvent }> {
    const ticket = await this.support.getTicket(tenantId, memorySpace, ticketId);
    if (!ticket) throw new Error("support_ticket_not_found");
    // WP-SECFIX1 (F1-3, L3 b): mottakeren må ALLEREDE stå på saken (kontaktens e-post, eller en avsender fra kildetråden registrert ved innlesing). Gjelder ALLE kallere, og avviser FØR noe sendes eller registreres: det nøstede `email.send`
    // (klasse D) kan aldri nås med en adresse en modell eller en ekstern avsender har funnet på.
    const recipient = input.to.trim();
    if (!(await this.recipientIsOnTicket(tenantId, memorySpace, ticket, recipient))) throw new Error(REPLY_RECIPIENT_NOT_ON_TICKET);
    // D-396 (JARVIS-046): idempotent svar - er et VELLYKKET `reply:<ticket_id>:<idempotency_key>` allerede registrert, sendes INTET på nytt (gateway kalles
    // ikke). Mislykkede forsøk lagres under en unik nøkkel (`reply-failed:...`) slik at samme idempotency_key kan prøves på nytt etter en feil.
    // Delta-review L-4: nøkkelen er scopet på TICKET - samme kallernøkkel på en annen ticket er et annet logisk svar og skal sendes (ikke stille droppes).
    const replySourceInstance = ticket.source_instance_id ?? requireGoogleAccount(this.accountEmail);
    const sentMessageId = replyEventSourceMessageId(ticket.ticket_id, input.idempotency_key);
    const prior = await this.support.findEventBySourceMessage(tenantId, memorySpace, ticket.source_type, replySourceInstance, sentMessageId);
    if (prior) return { sent: true, ticket: await this.support.getTicket(tenantId, memorySpace, ticketId), event: prior };
    let sent = false;
    let error: string | undefined;
    try {
      // SECURITY FIX #2 (D-68): `identity` er nå DEN OPPRINNELIGE kalleren sin
      // EKTE identitet (aldri fabrikkert) - `email.send` (klasse D) evaluerer
      // derfor den REELLE authority-modusen. En eier forblir sovereign uendret;
      // en delegat forblir delegat og MÅ ha en gyldig `approval` for NETTOPP
      // denne `send`-handlingen (samme godkjenning som ev. fulgte med selve
      // `support.reply`-kallet - IKKE en ny/parallell godkjenningsmekanisme).
      const result = await this.gateway.execute({
        identity, tool_id: "email", action: "send",
        parameters: { to: recipient, subject: input.subject, body: input.body },
        // Re-review LOW 6: klasse D under `classDPipeline.enforce: true` (produksjon) NEKTER uten nøkkel (`class_d_idempotency_key_required`). Deterministisk avledet av ticket + kallerens nøkkel (se `replySendIdempotencyKey`);
        // gir i tillegg ledger-idempotens på selve utsendelsen (en retry etter krasj mellom sending og registrering sender ikke på nytt; et ukjent utfall blokkerer replay).
        idempotency_key: replySendIdempotencyKey(ticket.ticket_id, input.idempotency_key),
        ...(approval !== undefined ? { approval } : {})
      });
      sent = result.ok;
      if (!result.ok) error = result.reason;
    } catch (err) {
      error = sanitizeError(err);
    }
    const ingestResult = await this.support.ingestMessage(tenantId, memorySpace, {
      // WP-P3 K3 (JARVIS-104): svaret registreres på DENNE ticketen (id-oppslag), aldri via (kilde, instans, tråd) - et manuelt ticket har ingen av dem og fikk før et nytt skygge-ticket.
      // Hendelsens dedupe-nøkkel (kildeinstans `?? accountEmail`, `source_message_id`) er uendret.
      ticket_id: ticket.ticket_id,
      channel: ticket.channel, source_type: ticket.source_type,
      source_instance_id: replySourceInstance,
      source_thread_id: ticket.source_thread_id ?? ticket.ticket_id,
      source_message_id: sent ? sentMessageId : `reply-failed:${input.idempotency_key}:${randomUUID()}`,
      // WP-SECFIX32: et ukjent utfall (tidsavbrudd/brudd etter sending) kan bety at svaret ER sendt - notatet sier aldri «feilet» da.
      subject: ticket.subject, summary: sent ? `Svar sendt til ${input.to}`
        : isUnconfirmedOutcomeReason(error ?? "") ? `Utfallet av svaret er ukjent (kan være sendt) - kontroller før nytt forsøk: ${error}`
          : `Svar-forsoek feilet: ${error ?? "ukjent feil"}`,
      is_from_customer: false, entity_resolution: ticket.entity_resolution,
      ...(sent ? {} : { outbound_outcome: "failed_send" as const }),
      ...(ticket.company_id !== null ? { company_id: ticket.company_id } : {}),
      ...(ticket.contact_id !== null ? { contact_id: ticket.contact_id } : {})
    });
    return { sent, ...(error !== undefined ? { error } : {}), ticket: ingestResult.ticket, event: ingestResult.event };
  }
}
