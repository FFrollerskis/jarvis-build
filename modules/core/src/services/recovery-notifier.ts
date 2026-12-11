import type pg from "pg";
import {
  isRecoveryContactSecretKeyFor,
  isStoredId,
  type RecoveryChannelKind,
  type RecoveryContactSource,
  type RecoveryNotificationRole,
  type RecoveryRecipient,
  type RecoveryRecipientResult
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { USABLE_MEMBER_PT_SQL } from "./recovery-approver-facts.ts";
import { CHANNEL_FAILURE_CODES, RedactedValue, type AlertChannelConfigSource, type AlertTransport, type ChannelFailureCode, type IndependentChannelKind } from "../security-events/index.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K6, §11.2): UAVHENGIG VARSLING av recovery over de EKSISTERENDE MC-13a-transportene (SMS via Twilio og Telegram, bak `AlertTransport`; ingen ny leverandør, ingen e-post, ingen SDK). Mottakerne kommer fra porten `RecoveryContactSource`: plattformmottakeren fra miljø/hemmelighets-
 * leverandør (samme kilde og samme legitimasjon som MC-13a) og per-person-kontakter fra `recovery_contacts`, der databasen KUN har en PEKER (`secret_path` + `secret_key`) og verdien (telefonnummer/chat-id) leses fra hemmelighetsleverandøren ved utsendelsen og pakkes i `RedactedValue` (gjengis aldri i logg,
 * revisjon, feil eller `toJSON`). MC-13a-filene er uendret: denne klassen konsumerer kun deres porter. Innholdet er en FAST kort mal (`renderRecoveryMessage` i kontraktene). En feil er alltid en kort KODE (`ChannelFailureCode`): aldri leverandørtekst, mottaker eller nøkkel; en melding som ikke kan sendes er aldri stillhet.
 *
 * Én legitimasjon: per-person-kontakter bruker plattformkanalens avsender, konto og nøkkel, så en kontakt MÅ ha SAMME kanaltype som plattformkanalen (`sms`/`telegram`); en annen type er en leveringsfeil (`channel_config_invalid`), aldri en stille omvei.
 */

/** Leser verdien en kontaktpeker viser til. Kaster aldri (en feil er `unavailable`). Produksjon: en tynn adapter over hemmelighetsleverandøren (MC-5a-hvelvet kobles av MC-9; i dag leses navnet fra miljø/leverandøren). */
export interface RecoverySecretReader {
  read(path: string, key: string): Promise<{ readonly status: "found"; readonly value: string } | { readonly status: "missing" } | { readonly status: "unavailable" }>;
}

const E164 = /^\+[1-9][0-9]{6,14}$/;
const TELEGRAM_CHAT_ID = /^-?[0-9]{5,20}$/;
/** Adressens form per kanal (samme mønstre som MC-13a): en verdi som ikke har formen er en leveringsfeil, aldri sendt. */
export function recoveryAddressValid(kind: RecoveryChannelKind, value: string): boolean {
  return (kind === "sms" ? E164 : TELEGRAM_CHAT_ID).test(value.trim());
}

interface ContactRow {
  contact_id: string;
  channel_kind: string;
  secret_path: string;
  secret_key: string;
}

const ACTIVE_CONTACT_SQL = `SELECT contact_id, channel_kind, secret_path, secret_key FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active'`;
/** Org-eierne som varsles (fiks-runde 2, B-M2): kun BRUKBARE medlemmer (aktiv, startet, ikke utløpt), både via `org_roles` og via organisasjonens eierpeker (joinet mot medlemsraden); en suspendert eier mottar ikke eier-varsler. */
const ORG_OWNERS_SQL = `SELECT person_id FROM (
    SELECT pt.person_id FROM person_tenants pt WHERE pt.tenant_id = $1 AND ${USABLE_MEMBER_PT_SQL} AND 'owner' = ANY(pt.org_roles)
    UNION
    SELECT o.owner_person_id FROM organizations o JOIN person_tenants pt ON pt.tenant_id = o.tenant_id AND pt.person_id = o.owner_person_id WHERE o.tenant_id = $1 AND ${USABLE_MEMBER_PT_SQL}
  ) owners WHERE person_id <> $2 ORDER BY person_id LIMIT 20`;

export interface PgRecoveryContactSourceOptions {
  readonly pool: pg.Pool;
  /** Plattformens kanal (MC-13a): mottaker, avsender, konto og nøkkel. */
  readonly channel: AlertChannelConfigSource;
  readonly secrets: RecoverySecretReader;
}

/** Produksjonskilden: plattformmottakeren fra MC-13a-konfigurasjonen og per-person-kontakter via pekerne i `recovery_contacts`. Kaster aldri. */
export class PgRecoveryContactSource implements RecoveryContactSource {
  constructor(private readonly options: PgRecoveryContactSourceOptions) {}

  async platform(): Promise<RecoveryRecipientResult> {
    let resolved: Awaited<ReturnType<AlertChannelConfigSource["resolve"]>>;
    try {
      resolved = await this.options.channel.resolve();
    } catch {
      return { status: "unavailable", code: "channel_config_unavailable" };
    }
    if (resolved.status === "unconfigured") return { status: "none" };
    if (resolved.status === "invalid") return { status: "unavailable", code: "channel_config_invalid" };
    if (resolved.status === "unavailable") return { status: "unavailable", code: "channel_config_unavailable" };
    return { status: "found", recipient: { role: "platform", contact_id: null, kind: resolved.config.kind, address: resolved.config.recipient } };
  }

  async forPerson(tenantId: string, personId: string, role: Exclude<RecoveryNotificationRole, "platform">): Promise<RecoveryRecipientResult> {
    if (!isStoredId(tenantId) || !isStoredId(personId)) return { status: "none" };
    let row: ContactRow | undefined;
    try {
      row = await withTenantTransaction(this.options.pool, tenantId, async (client) => (await client.query(ACTIVE_CONTACT_SQL, [tenantId, personId])).rows[0] as ContactRow | undefined);
    } catch {
      return { status: "unavailable", code: "contact_unavailable" };
    }
    if (row === undefined) return { status: "none" };
    if (row.channel_kind !== "sms" && row.channel_kind !== "telegram") return { status: "unavailable", code: "contact_invalid" };
    // Leserens sperre (fiks-runde 1, B-L1; databasens CHECK gjør det samme): nøkkelnavnet MÅ være avledet av nøyaktig (tenant, person), så en peker aldri kan lese en annen persons eller tenants hemmelighet.
    if (!isRecoveryContactSecretKeyFor(tenantId, personId, row.secret_key)) return { status: "unavailable", code: "contact_invalid" };
    let read: Awaited<ReturnType<RecoverySecretReader["read"]>>;
    try {
      read = await this.options.secrets.read(row.secret_path, row.secret_key);
    } catch {
      return { status: "unavailable", code: "contact_unavailable" };
    }
    if (read.status === "unavailable") return { status: "unavailable", code: "contact_unavailable" };
    // Peker uten verdi eller med en verdi uten riktig form: aldri stille (en registrert kontakt som ikke kan nås er en leveringsfeil).
    if (read.status === "missing") return { status: "unavailable", code: "contact_missing" };
    if (!recoveryAddressValid(row.channel_kind, read.value)) return { status: "unavailable", code: "contact_invalid" };
    return { status: "found", recipient: { role, contact_id: row.contact_id, kind: row.channel_kind, address: new RedactedValue(read.value.trim()) } };
  }

  async orgOwners(tenantId: string, excludePersonId: string): Promise<readonly RecoveryRecipientResult[]> {
    if (!isStoredId(tenantId)) return [];
    let owners: string[];
    try {
      owners = await withTenantTransaction(this.options.pool, tenantId, async (client) => ((await client.query(ORG_OWNERS_SQL, [tenantId, excludePersonId])).rows as Array<{ person_id: string }>).map((r) => r.person_id));
    } catch {
      return [{ status: "unavailable", code: "contact_unavailable" }];
    }
    const out: RecoveryRecipientResult[] = [];
    for (const owner of owners) out.push(await this.forPerson(tenantId, owner, "org_owner"));
    return out;
  }
}

export interface RecoveryNotifierOptions {
  /** Plattformens kanal (legitimasjon: avsender, konto, nøkkel). Leses ved HVER utsendelse (rotasjon virker uten omstart). */
  readonly channel: AlertChannelConfigSource;
  readonly transports: Partial<Record<IndependentChannelKind, AlertTransport>>;
  /** Forsøk per mottaker (standard 2) for flyktige feil (`transport_unreachable`, `transport_error`, `transport_outcome_unknown`). En avvist melding og konfigurasjonsfeil prøves aldri på nytt. */
  readonly attempts?: number | undefined;
  /** Frist per forsøk i ms (standard 10 000); et avbrudd er `transport_outcome_unknown`. */
  readonly timeoutMs?: number | undefined;
}

export type RecoveryDeliveryResult = { readonly ok: true } | { readonly ok: false; readonly code: ChannelFailureCode };

const TRANSIENT: ReadonlySet<ChannelFailureCode> = new Set<ChannelFailureCode>(["transport_unreachable", "transport_error", "transport_outcome_unknown"]);

/** Leverer ÉN ferdig melding til ÉN mottaker over MC-13a-transporten. Kaster aldri; svarer en kort kode. Verdiene avdekkes kun her, rett før kallet, og holdes ikke i noe objekt. */
export class RecoveryNotifier {
  private readonly attempts: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: RecoveryNotifierOptions) {
    this.attempts = Number.isSafeInteger(options.attempts) && (options.attempts as number) >= 1 && (options.attempts as number) <= 5 ? (options.attempts as number) : 2;
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && (options.timeoutMs as number) >= 100 && (options.timeoutMs as number) <= 60_000 ? (options.timeoutMs as number) : 10_000;
  }

  async deliver(recipient: RecoveryRecipient, text: string): Promise<RecoveryDeliveryResult> {
    let resolved: Awaited<ReturnType<AlertChannelConfigSource["resolve"]>>;
    try {
      resolved = await this.options.channel.resolve();
    } catch {
      return { ok: false, code: "channel_config_unavailable" };
    }
    if (resolved.status === "unconfigured") return { ok: false, code: "channel_not_configured" };
    if (resolved.status === "invalid") return { ok: false, code: "channel_config_invalid" };
    if (resolved.status === "unavailable") return { ok: false, code: "channel_config_unavailable" };
    const config = resolved.config;
    if (recipient.kind !== config.kind) return { ok: false, code: "channel_config_invalid" };
    const transport = this.options.transports[config.kind];
    if (transport === undefined) return { ok: false, code: "channel_transport_missing" };
    let last: ChannelFailureCode = "transport_error";
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      try {
        const request = { recipient: recipient.address.reveal(), sender: config.sender?.reveal() ?? null, account: config.account?.reveal() ?? null, text };
        const outcome = await transport.send(request, config.credential.reveal(), { signal: AbortSignal.timeout(this.timeoutMs) });
        if (outcome.ok === true) return { ok: true };
        // En transport som svarer en kode utenfor den lukkede listen er en generell feil (aldri leverandørtekst videre).
        last = (CHANNEL_FAILURE_CODES as readonly string[]).includes(outcome.code) ? outcome.code : "transport_error";
      } catch {
        last = "transport_error";
      }
      if (!TRANSIENT.has(last)) break;
    }
    return { ok: false, code: last };
  }
}
