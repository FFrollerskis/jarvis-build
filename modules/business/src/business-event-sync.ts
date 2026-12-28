import type pg from "pg";
import { correlationFields, type IdentityContext, type JsonValue, type MemorySpace, type RunCorrelation, type SweepFailureCollector } from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, sweepTargets } from "@jarvis/core";
import { googleAccountFromEnv, requireGoogleAccount, type ToolGateway } from "@jarvis/tool-gateway";
import { BusinessCrossScopeReferenceError } from "./references.ts";
import type { BusinessService, RecordActivityInput } from "./service.ts";
import type { OpenLoopService } from "./open-loop-service.ts";

/**
 * UA-3 business-event-linkage (D-57): normaliserer Gmail/Calendar-hendelser
 * fra de EKSISTERENDE UA-0/UA-7-P0-connectorene (`GmailTransport`/
 * `GoogleCalendarTransport`, allerede host-bevist gjennom personlig daily
 * brief) inn i Business OS-tidslinjen ("Hva skjer med kunde X?" -
 * akseptansekriterium 1). Arkitektur (§7 i byggeordren): provider ->
 * eksisterende connector (via ToolGateway, SAMME trusted vei som daily
 * brief) -> deterministisk entitetsgjenkjenning (§9) -> `business_activities`
 * (idempotent via EKSISTERENDE `ON CONFLICT`, §10) -> open-loop-reevaluering
 * (§11, gjenbruker `OpenLoopService.runSweep()` uendret - ingen ny
 * open-loop-mekanisme).
 *
 * Kritisk arkitekturprinsipp (§15/DPIA): body-tekst/beskrivelse/vedlegg
 * flyter KUN gjennom denne funksjonen forbigående (for å finne
 * avsender/deltakere) - ALDRI lagret i `business_activities.summary`, som
 * kun får en kort, sikker, allerede-strukturert tekst (emne/tittel).
 * `canonical_uri` peker TILBAKE til kilden (Gmail-lenke/Calendar
 * `html_link`) - aldri en kopi av innholdet.
 *
 * Entitetsgjenkjenning er BEVISST fullt deterministisk (§9: "do not let an
 * LLM freely decide customer identity where deterministic keys exist") -
 * ingen AI Mesh-bruk i dette sliceet (samme valg som D-53 sin
 * open-loop-deteksjon). Ved 0 eller >1 treff (tvetydig) hoppes hendelsen
 * OVER - aldri en gjettet kobling ("never silently link the wrong
 * company").
 */

export interface GmailSyncStats {
  scanned: number;
  recorded: number;
  unmatched: number;
  ambiguous: number;
  /** Satt KUN ved en providerfeil (§9 i HOST FIX #1-ordren) - en sanitert, kort
   *  feilklasse (samme `result.reason`-tekst ToolGateway allerede gir, ALDRI
   *  et rått credential/token). Fravær betyr vellykket synk (kan fortsatt ha
   *  scanned=0 hvis ingen nye meldinger fantes). */
  error?: string;
}

export interface CalendarSyncStats {
  scanned: number;
  recorded: number;
  unmatched: number;
  ambiguous: number;
  /** Samme som `GmailSyncStats.error` - uavhengig av Gmail sin status. */
  error?: string;
}

export interface BusinessEventSyncResult {
  gmail: GmailSyncStats;
  calendar: CalendarSyncStats;
  open_loops_reevaluated: boolean;
}

interface GmailMessage {
  id?: string;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  at?: string;
  /** `"true"` når leverandøren har merket meldingen som sendt fra kontoen (Gmail-etiketten SENT, satt av transporten). Fraværende/annen verdi = innkommende. */
  sent?: string;
}

interface CalendarEvent {
  id?: string;
  title?: string;
  start?: string;
  html_link?: string;
  organizer?: string;
  attendees?: string[];
}

/**
 * Trekker ut e-postadressen fra et RFC 5322 "From"/"To"/"Cc"-headerfelt
 * (f.eks. `"Kari Nordmann" <kari@acme.no>` eller rett og slett
 * `kari@acme.no`). Rent, deterministisk - ingen nettverk/AI.
 */
export function extractEmailAddress(header: string | undefined | null): string | null {
  if (!header) return null;
  // WP-SECFIX1 fiksrunde 1 (F4): STRENG og fail-closed. Kontrolltegn (linjeskift, NUL, bidi, nullbredde) gir null.
  // Fiksrunde 2 (F4): en brettet header (RFC 5322-avfolding: linjeskift + mellomrom/tab) avfoldes til ETT mellomrom FØR kontrolltegn-sjekken. Et linjeskift uten mellomrom/tab etter, en frittstående CR og en tab uten linjeskift foran er ikke et brett og gir fortsatt null.
  const unfolded = header.replace(/\r?\n[ \t]+/g, " ");
  if (/\p{C}/u.test(unfolded)) return null;
  const trimmed = unfolded.trim();
  // Anførte visningsnavn fjernes FØR noe annet: en adresse inne i et anført visningsnavn er visningsnavn, ikke avsenderen (`"<konto>" <angriper>`). Uavsluttet anførsel gir null.
  const withoutQuoted = trimmed.replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (withoutQuoted.includes('"')) return null;
  // Flere adresser (komma/semikolon utenfor anførsel) er ikke en enkelt avsender.
  if (/[,;]/.test(withoutQuoted)) return null;
  let candidate: string;
  if (/[<>]/.test(withoutQuoted)) {
    // Nøyaktig én vinkelparentes-gruppe, forankret i slutten; teksten foran er et uanført visningsnavn som ikke kan inneholde en adresse.
    const m = withoutQuoted.match(/^([^<>]*)<([^<>]+)>\s*$/);
    if (m === null || (m[1] ?? "").includes("@")) return null;
    candidate = (m[2] ?? "").trim();
  } else {
    // Bart adressefelt: hele headeren (uten anførte deler) er adressen; en anført rest uten vinkelparentes er ikke en tolkbar adresse.
    if (withoutQuoted.trim() !== trimmed) return null;
    candidate = trimmed;
  }
  return EMAIL_ADDRESS_SHAPE.test(candidate) ? candidate.toLowerCase() : null;
}

/** Ren adresseform: nøyaktig én `@`, ingen mellomrom/anførselstegn/parenteser/vinkler/kolon/backslash, og et punktum i domenedelen (ikke først eller sist). */
const EMAIL_ADDRESS_SHAPE = /^[^\s@<>",;:()[\]\\]+@[^\s@<>",;:()[\]\\.]+(?:\.[^\s@<>",;:()[\]\\.]+)+$/;

/**
 * Deler et adressefelt (To/Cc) i enkeltadresser: kun komma UTENFOR anførsel og vinkelparenteser deler. Tomme deler droppes. En anført visningsnavn-komma (`"Etternavn, Fornavn" <a@b>`) deler ikke.
 */
export function splitAddressList(header: string | undefined | null): string[] {
  if (!header) return [];
  const parts: string[] = [];
  let current = "";
  let inQuote = false;
  let inAngle = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i] as string;
    if (inQuote) {
      current += ch;
      if (ch === "\\" && i + 1 < header.length) { current += header[i + 1] as string; i++; } else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') { inQuote = true; current += ch; continue; }
    if (ch === "<") inAngle = true;
    else if (ch === ">") inAngle = false;
    if (ch === "," && !inAngle) { parts.push(current); current = ""; continue; }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * Slår sammen From/To/Cc til et deduplisert sett av MOTPART-adresser (§7:
 * en e-post kan være INN (From=kunde) eller UT (To=kunde) - konto-eierens
 * egen adresse ekskluderes alltid, uansett hvilket felt den står i).
 */
export function extractCounterpartEmails(
  message: { from?: string; to?: string; cc?: string },
  accountEmail: string
): string[] {
  const account = accountEmail.trim().toLowerCase();
  const addresses = new Set<string>();
  for (const header of [message.from, message.to, message.cc]) {
    if (!header) continue;
    for (const part of splitAddressList(header)) {
      const email = extractEmailAddress(part);
      if (email && email !== account) addresses.add(email);
    }
  }
  return [...addresses];
}

/**
 * WP-SECFIX1 (F3-1, L9): hvem kan gi et KONTAKT-TREFF for en e-post som havner på kundens tidslinje (`business_activities.summary` = emnet, lagret uten rensing)?
 * - UT: KUN når leverandøren selv merker meldingen som sendt fra kontoen (`sent === "true"`, avledet av Gmail-etiketten SENT i transporten): mottakerne (To/Cc) som før - eieren har selv valgt dem.
 *   «Utgående» avgjøres ALDRI av at From er lik kontoens adresse: From er en uautentisert header som enhver avsender kan sette.
 * - INN (alt annet, også From = kontoens adresse UTEN SENT-signalet): KUN avsenderen (From), og From = kontoen uten signalet gir INGEN treff (fail-closed: behandles som en innkommende melding fra en ukjent avsender).
 *   To/Cc kan settes av enhver avsender, så en ukjent avsender med en kjent kontakt i Cc fikk tidligere emnet sitt på kundens tidslinje.
 * - From som mangler eller ikke lar seg tolke (flere adresser, kontrolltegn, ukjent form) gir INGEN kandidater.
 * RESTRISIKO (dokumentert i runbooken): From er fortsatt IKKE autentisert for innkommende e-post (ingen SPF/DKIM/DMARC brukes); en forfalsket From = en kjent kontakt gir treff. Lesingen av tidslinjen er `untrusted`.
 * ETIKETTEN SENT (fiksrunde 2, F8): bekreftet mot dokumentasjonen, lest 2026-12-16 (kilder og ordrette sitater i runbooken `WPSECFIX1_INFORMED_CONFIRMATION.md`, avsnitt 5): Gmail setter den automatisk på meldinger sendt med drafts.send eller messages.send
 * (også på meldinger lagt inn med messages.insert med brukerens adresse i From, og sendt fra weben), og en klient kan ikke sette eller fjerne den. UTLEDET, ikke sitert: at `labelIds` er med i `format=full`-svaret, og at en innkommende e-post ikke får etiketten.
 * `NOT VERIFIED` mot en ekte konto (aldri `VERIFIED`): selv-sendt, alias, «send som» og import. Mangler etiketten på noe kontoen selv sendte, er feilmodusen tapt funksjon (utgående e-post føres ikke på tidslinjen);
 * står den på noe kontoen IKKE sendte, gjelder UT-regelen (mottakerne matcher) for akkurat den meldingen.
 */
export function extractMatchCandidateEmails(
  message: { from?: string; to?: string; cc?: string; sent?: string },
  accountEmail: string
): string[] {
  const account = accountEmail.trim().toLowerCase();
  const sender = extractEmailAddress(message.from);
  if (sender === null) return [];
  if (message.sent === "true") return extractCounterpartEmails({ ...(message.to !== undefined ? { to: message.to } : {}), ...(message.cc !== undefined ? { cc: message.cc } : {}) }, accountEmail).filter((email) => email !== sender);
  if (sender === account) return [];
  return [sender];
}

/**
 * WP-SECFIX1 fiksrunde 1 (F6): hvem kan gi et KONTAKT-TREFF for et kalendermøte (`business_activities.summary` = møtetittelen, lagret uten rensing)?
 * Kalenderinvitasjoner kan sendes av hvem som helst, og deltakerlisten settes av arrangøren. Samme prinsipp som for e-post:
 * - Arrangøren er en annen enn kontoen: KUN arrangøren gir treff (en fremmed arrangør kan ikke legge en kjent kontakt til som deltaker og dermed få tittelen sin på kundens tidslinje).
 * - Arrangøren er kontoen selv: deltakerne gir treff (eieren har selv invitert dem).
 * - Arrangør som mangler eller ikke lar seg tolke som EN adresse gir INGEN kandidater (fail-closed).
 * RESTRISIKO (dokumentert i runbooken): arrangørfeltet er leverandørdata og er ikke verifisert her.
 */
export function extractCalendarCandidateEmails(
  event: { organizer?: string; attendees?: string[] },
  accountEmail: string
): string[] {
  const account = accountEmail.trim().toLowerCase();
  const organizer = extractEmailAddress(event.organizer);
  if (organizer === null) return [];
  if (organizer !== account) return [organizer];
  const attendees: string[] = [];
  for (const raw of event.attendees ?? []) {
    const address = extractEmailAddress(raw);
    if (address !== null && address !== account && !attendees.includes(address)) attendees.push(address);
  }
  return attendees;
}

/**
 * Bounded, kort feilklasse for `syncTenant()` sin per-provider `error`-felt
 * (§9/§17 i HOST FIX #1-ordren) - ALDRI credential/token/authorization-
 * header-innhold. `err.message` her kommer UTELUKKENDE fra
 * `ToolGateway.execute()` sin egen `result.reason` (en kort, allerede
 * kontrollert klassifiseringsstreng som ToolGateway selv aldri fyller med
 * rå secret-verdier - se `gateway.ts` sin `deny()`/catch-håndtering), men
 * lengden begrenses likevel her som ekstra forsvar i dybden (samme
 * `.slice(0, N)`-presedens som ToolGateway selv bruker på tool-feilmeldinger).
 */
function sanitizeSyncError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 120);
}

export class BusinessEventSyncService {
  constructor(
    private readonly gateway: ToolGateway,
    private readonly business: BusinessService,
    private readonly openLoops: OpenLoopService,
    // WP-SECFIX28 (D-534 d): ingen innebygd standardadresse; uten konto er e-post- og kalendersynken AV (`requireGoogleAccount`).
    private readonly accountEmail: string | undefined = googleAccountFromEnv()
  ) {}

  async syncGmailActivities(
    tenantId: string,
    memorySpace: MemorySpace,
    identity: IdentityContext,
    opts: { max?: number; query?: string; correlation?: Partial<RunCorrelation> } = {}
  ): Promise<GmailSyncStats> {
    const stats: GmailSyncStats = { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 };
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
      if (!message.id) continue;
      // WP-SECFIX1 (L9): kun avsenderen gir treff for innkommende e-post (se `extractMatchCandidateEmails`); utgående e-post (From = konto-eieren) matcher mottakerne som før.
      const counterparts = extractMatchCandidateEmails(message, accountEmail);
      const matched = await this.resolveUniqueContact(tenantId, memorySpace, counterparts);
      if (matched === "ambiguous") { stats.ambiguous++; continue; }
      if (!matched) { stats.unmatched++; continue; }
      await this.recordMatched(tenantId, memorySpace, matched, {
        activity_type: "email",
        summary: `E-post: ${message.subject || "(uten emne)"}`,
        source_type: "gmail",
        source_instance_id: accountEmail,
        external_id: message.id,
        canonical_uri: `https://mail.google.com/mail/u/0/#all/${message.id}`,
        ...(message.at !== undefined ? { occurred_at: message.at } : {})
      });
      stats.recorded++;
    }
    return stats;
  }

  async syncCalendarActivities(
    tenantId: string,
    memorySpace: MemorySpace,
    identity: IdentityContext,
    opts: { fromIso?: string; toIso?: string; max?: number; correlation?: Partial<RunCorrelation> } = {}
  ): Promise<CalendarSyncStats> {
    const stats: CalendarSyncStats = { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 };
    const now = new Date();
    const fromIso = opts.fromIso ?? new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const toIso = opts.toIso ?? new Date(now.getTime() + 7 * 86_400_000).toISOString();
    const accountEmail = requireGoogleAccount(this.accountEmail);
    const result = await this.gateway.execute({
      identity, tool_id: "calendar", action: "list_events",
      parameters: { from: fromIso, to: toIso, max: opts.max ?? 25 },
      ...correlationFields(opts.correlation)
    });
    if (!result.ok) throw new Error(result.reason);
    const events = ((result.data as { events?: JsonValue[] } | undefined)?.events ?? []) as CalendarEvent[];
    for (const event of events) {
      stats.scanned++;
      if (!event.id) continue;
      const counterparts = extractCalendarCandidateEmails(event, accountEmail);
      const matched = await this.resolveUniqueContact(tenantId, memorySpace, counterparts);
      if (matched === "ambiguous") { stats.ambiguous++; continue; }
      if (!matched) { stats.unmatched++; continue; }
      await this.recordMatched(tenantId, memorySpace, matched, {
        activity_type: "meeting",
        summary: `Møte: ${event.title || "(uten tittel)"}`,
        source_type: "calendar",
        source_instance_id: accountEmail,
        external_id: event.id,
        canonical_uri: event.html_link || `calendar:${accountEmail}:${event.id}`,
        ...(event.start !== undefined ? { occurred_at: event.start } : {})
      });
      stats.recorded++;
    }
    return stats;
  }

  /**
   * Full synkronisering for ÉN tenant: Gmail + Calendar, deretter en
   * målrettet open-loop-reevaluering (§11 - gjenbruker `OpenLoopService`
   * UENDRET, ingen ny mekanisme). Trygt å kalle gjentatte ganger
   * (idempotent via `recordActivity`s eksisterende `ON CONFLICT`).
   *
   * HOST FIX #1 (§9 i byggeordren, ekte host-funn run_id `7c5a5289`): Gmail
   * OG Calendar synkroniseres UAVHENGIG av hverandre - en feil i den ene
   * (f.eks. et midlertidig credential-/rate-limit-problem hos KUN én
   * provider) skal ALDRI skjule eller blokkere den andre. Feilen fanges her
   * (IKKE i selve `syncGmailActivities()`/`syncCalendarActivities()`, som
   * fortsatt kaster for direkte kallere som ønsker fail-fast) og
   * rapporteres som en sanitert `error`-streng PÅ DEN AKTUELLE providerens
   * stats-objekt - `result.reason` fra `ToolGateway.execute()` er allerede
   * en kort, kontrollert klassifiseringsstreng (f.eks.
   * "credential_unavailable"), ALDRI et rått credential/token (ToolGateway
   * logger/returnerer aldri selve secret-verdien).
   */
  async syncTenant(tenantId: string, memorySpace: MemorySpace, identity: IdentityContext, correlation?: Partial<RunCorrelation>): Promise<BusinessEventSyncResult> {
    const opts = correlation === undefined ? {} : { correlation };
    const [gmail, calendar] = await Promise.all([
      this.syncGmailActivities(tenantId, memorySpace, identity, opts).catch(
        (err: unknown): GmailSyncStats => ({ scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0, error: sanitizeSyncError(err) })
      ),
      this.syncCalendarActivities(tenantId, memorySpace, identity, opts).catch(
        (err: unknown): CalendarSyncStats => ({ scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0, error: sanitizeSyncError(err) })
      )
    ]);
    await this.openLoops.runSweep(tenantId, memorySpace);
    return { gmail, calendar, open_loops_reevaluated: true };
  }

  /**
   * §9: eksakt ETT deterministisk kontakt-treff blant kandidat-adressene ->
   * matched; 0 treff -> `null` (unmatched); >1 DISTINKT selskap blant
   * treffene -> `"ambiguous"` (aldri gjett hvilket selskap som er riktig).
   */
  /** Aktiviteten for den gjenkjente kontakten. En eldre kontakt kan peke til et selskap i et annet område (tjenesten avviser nå slike koblinger): da skrives aktiviteten uten selskapet, så synkroniseringen ikke stopper på den. */
  private async recordMatched(
    tenantId: string,
    memorySpace: MemorySpace,
    matched: { contact_id: string; company_id: string | null },
    input: Omit<RecordActivityInput, "contact_id" | "company_id">
  ): Promise<void> {
    const record = (companyId: string | null): Promise<unknown> =>
      this.business.recordActivity(tenantId, memorySpace, { ...input, contact_id: matched.contact_id, ...(companyId !== null ? { company_id: companyId } : {}) });
    try {
      await record(matched.company_id);
    } catch (err) {
      if (!(err instanceof BusinessCrossScopeReferenceError) || err.field !== "company_id") throw err;
      await record(null);
    }
  }

  private async resolveUniqueContact(
    tenantId: string,
    memorySpace: MemorySpace,
    candidateEmails: string[]
  ): Promise<{ contact_id: string; company_id: string | null } | "ambiguous" | null> {
    let firstMatch: { contact_id: string; company_id: string | null } | null = null;
    const distinctCompanyIds = new Set<string | null>();
    for (const email of candidateEmails) {
      const contacts = await this.business.findContactsByEmail(tenantId, memorySpace, email);
      if (contacts.length > 1) return "ambiguous";
      if (contacts.length === 1) {
        const contact = contacts[0]!;
        firstMatch ??= { contact_id: contact.contact_id, company_id: contact.company_id };
        distinctCompanyIds.add(contact.company_id);
      }
    }
    if (!firstMatch) return null;
    if (distinctCompanyIds.size > 1) return "ambiguous";
    return firstMatch;
  }
}

/**
 * §19/§20 i byggeordren: periodisk kall-punkt for `DailyScheduler` (SAMME
 * reboot-durable, tenant-uavhengige claim-mekanisme som `business-open-loop-
 * sweep`/personlig daily brief - ingen ny kø). Itererer alle bedrifts-
 * tenants og synker hver uavhengig (bounded, LIMIT 200, samme mønster som
 * `runOpenLoopSweepForAllTenants`), tenant-scoped, trygt å kalle flere
 * ganger (selve synkroniseringen er idempotent). Én tenant sin feil (f.eks.
 * midlertidig Gmail-rate-limit) velter ALDRI resten.
 *
 * Q-27 (2026-08-18, D-65): tenant-katalogen leses via den DELTE, RLS-trygge
 * `listBusinessTenantIds()` (@jarvis/core) - ALDRI en rå `pool.query`
 * direkte mot `tenants` (som var strukturelt RLS-blind, se D-65).
 *
 * Kjent, dokumentert forenkling (ikke stille utelatt): alle bedrifts-
 * tenants deler i dag SAMME ene tilkoblede Google-konto
 * (`JARVIS_GOOGLE_ACCOUNT`) - deterministisk kontakt-e-post-gjenkjenning
 * sikrer likevel korrekt tenant-attribusjon selv fra én delt innboks (§7 i
 * DPIA-notatet). Per-tenant Gmail/Calendar-kall er heller ikke slått sammen
 * til ett felles hent-kall - akseptabelt for dagens fåtalls-tenant-skala,
 * en fremtidig optimalisering hvis tenant-antallet vokser (se Q-25).
 */
export async function runBusinessEventSyncForAllTenants(
  pool: pg.Pool,
  syncService: BusinessEventSyncService,
  failures?: SweepFailureCollector,
  /** WP-K (JARVIS-054): kjøringens oppgave-/spor-ID (`ScheduledRun` fra `DailyScheduler.start`) - ender i revisjonsradene og policy-journalen til hvert `person_id: "system"`-kall. */
  correlation?: Partial<RunCorrelation>
): Promise<Record<string, BusinessEventSyncResult>> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). En policy-ekskludert org er IKKE en feil og får ingen resultatrad.
  const tenantIds = await sweepTargets("business-events-sync", () => listBusinessTenantIds(pool, 200));
  const results: Record<string, BusinessEventSyncResult> = {};
  for (const tenantId of tenantIds) {
    const identity: IdentityContext = {
      person_id: "system", tenant_id: tenantId, memory_space_id: "business",
      session_id: `business-events-sync-${tenantId}`, device_id: "jarvis-core",
      channel: "api", auth_strength: "active"
    };
    try {
      await inOrgRuntime("business-events-sync", tenantId, async () => {
        const synced = await syncService.syncTenant(tenantId, "business", identity, correlation);
        results[tenantId] = synced;
        // `syncTenant()` fanger provider-feil per provider og returnerer dem som `error` på stats-objektet (Gmail og Calendar skjuler ikke hverandre).
        // Det er fortsatt arbeid som ikke ble gjort - registrer det, ellers ser en nede Gmail-synk ut som en fullført dag (D-442).
        if (synced.gmail.error !== undefined) failures?.record(tenantId, synced.gmail.error, "gmail");
        if (synced.calendar.error !== undefined) failures?.record(tenantId, synced.calendar.error, "calendar");
      });
    } catch (err) {
      // Én tenant sin synk-feil skal aldri velte hele sveipet for andre tenants -
      // isolasjonen er UENDRET, kun stillheten var feilen (D-227, samme anti-mønster-klasse som D-218-222).
      console.error(JSON.stringify({
        msg: "business_event_sync_tenant_failed", tenant_id: tenantId,
        error: err instanceof Error ? err.message : String(err)
      }));
      failures?.record(tenantId, err);
      results[tenantId] = {
        gmail: { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 },
        calendar: { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 },
        open_loops_reevaluated: false
      };
    }
  }
  return results;
}
