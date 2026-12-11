import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  RECOVERY_CONTACT_TEST_CODE_RE,
  RECOVERY_SECRET_KEY_RE,
  RECOVERY_SECRET_PATH_RE,
  hashRecoveryCancelToken,
  isRecoveryContactSecretKeyFor,
  isStoredId,
  isValidTenantIdInput,
  newRecoveryCancelToken,
  recoverySignalOf,
  renderRecoveryContactChangeMessage,
  renderRecoveryContactTestMessage,
  type RecoveryChannelKind,
  type RecoverySignalKind,
  type RecoverySignalSink
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { RedactedValue, type AlertChannelConfigSource } from "../security-events/index.ts";
import { writeAudit } from "./audit-writer.ts";
import { recoveryAddressValid, type RecoveryNotifier, type RecoverySecretReader } from "./recovery-notifier.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K6, §11.2): GJENOPPRETTINGSKONTAKTER. En person har høyst ÉN aktiv kontakt (kun en PEKER mot hemmelighetsleverandøren i `recovery_contacts`; verdien lagres aldri i databasen eller loggen). Kontakten TESTES før bruk (test-send med en engangskode som må bekreftes), og
 * å ENDRE en kontakt er selv en høyrisikohandling: den nye kontakten blir `pending_change` (databasen setter nedkjølingen til 24 timer fra SIN klokke), den GAMLE kontakten varsles med en engangskode for å avbryte byttet (kun hash lagres), og først etter at nedkjølingen er utløpt, testen er bekreftet
 * OG databasen har bevis for at den gamle kontakten FIKK varselet (`old_contact_notified_at`) avløser den nye den gamle. Kan den gamle kontakten ikke varsles, avvises byttet (fail closed: aldri et bytte uten at den som eier den gamle kontakten har fått vite det); en prosess som dør mellom opprettelsen
 * og varselet etterlater et bytte uten bevis, og `tick()` sender varselet på nytt (med en ny kode, siden den første aldri ble levert) til det er levert. Alt er DORMANT bak `JARVIS_MC_RECOVERY`.
 *
 * FIKS-RUNDE 1: (a) avbruddskoden har en innløsningsvei (`POST /recovery/contact/cancel` og `recovery.sh contact-cancel-change`); (b) varselet er BEVIST i databasen; (c) en kontakt som var aktiv og er fjernet siste 24 timer kan ikke erstattes uten bytte-løpet (`remove` + `register` omgikk nedkjølingen og varselet);
 * (d) en aktivering som ikke treffer nøyaktig én rad ruller HELE transaksjonen tilbake; (e) testkoden har forsøksgrenser (høyst 3 utsendelser og 5 gale koder per time per kontakt, DB-bakte; 10 gale totalt gjør kontakten terminal); (f) nøkkelnavnet er avledet av (tenant, person, plass) og håndheves her og i databasen.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Testkoden (10 tegn Crockford, 50 bit) er gyldig i 15 minutter fra utsendelsen. */
export const RECOVERY_CONTACT_TEST_CODE_TTL_MS = 15 * 60_000;
/** Forsøksgrenser for testkoden (A-L8; databasen har de samme takene som CHECK): utsendelser per time, gale koder per time og gale koder totalt før kontakten er terminal. */
export const RECOVERY_CONTACT_TEST_SEND_MAX = 3;
export const RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX = 5;
export const RECOVERY_CONTACT_TEST_BAD_TOTAL_MAX = 10;
/** Tidligst så lenge etter opprettelsen sender `tick()` et manglende bytte-varsel på nytt (registreringens egen utsendelse skal ha tid til å bli ferdig). */
export const RECOVERY_CONTACT_NOTIFY_RETRY_AFTER_S = 120;
/** `jarvis_list_all_tenant_ids` gir aldri mer enn dette (en full katalog kan ha kuttet bort tenanter: synlig i `tick()`-resultatet). */
export const RECOVERY_CONTACT_TICK_CATALOG_CAP = 1000;

export type ContactDenial =
  | "input_invalid" | "contact_unreadable" | "channel_kind_mismatch" | "channel_unavailable" | "pending_exists" | "same_slot" | "old_contact_not_notified" | "not_found" | "not_pending" | "send_failed" | "code_invalid" | "code_expired" | "no_test_sent" | "rejected_by_database"
  | "rate_limited" | "attempts_exhausted";

/** Kastes inni registreringens transaksjon: den nye kontakten bruker SAMME plass (nøkkelnavn) som forgjengeren, så en ny verdi under navnet ville overskrevet forgjengerens adresse (aldri et bytte uten at den gamle adressen kan varsles). */
class SameSlot extends Error {
  constructor() {
    super("recovery_contact_same_slot");
    this.name = "SameSlot";
  }
}

export type RegisterContactOutcome =
  | { readonly ok: true; readonly contact_id: string; readonly state: "pending_test" | "pending_change" }
  | { readonly ok: false; readonly code: ContactDenial };

export interface RecoveryContactServiceOptions {
  readonly pool: pg.Pool;
  readonly notifier: RecoveryNotifier;
  readonly secrets: RecoverySecretReader;
  /** Plattformens kanal: per-person-kontakter bruker SAMME legitimasjon, så kontaktens kanaltype MÅ være plattformkanalens. */
  readonly channel: AlertChannelConfigSource;
  readonly signals?: RecoverySignalSink | undefined;
}

interface ContactRow {
  contact_id: string;
  person_id: string;
  channel_kind: RecoveryChannelKind;
  secret_path: string;
  secret_key: string;
  state: string;
}

const COLUMNS = "contact_id, person_id, channel_kind, secret_path, secret_key, state";
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const newContactId = (): string => `rcn-${randomUUID()}`;
/** 10 tegn Crockford base32 (50 bit) fra `randomBytes`: uten I, L, O, U (aldri forvekslet). */
export function newContactTestCode(): string {
  const bytes = randomBytes(10);
  let out = "";
  for (const byte of bytes) out += CROCKFORD[byte % 32];
  return out;
}

/** Kastes inni en transaksjon når en forventet enkeltrad-oppdatering ikke traff (hele transaksjonen ruller tilbake). */
class ContactRaced extends Error {
  constructor() {
    super("recovery_contact_raced");
    this.name = "ContactRaced";
  }
}

export class RecoveryContactService {
  private signalFailures = 0;

  constructor(private readonly options: RecoveryContactServiceOptions) {}

  stats(): { signal_failures: number } {
    return { signal_failures: this.signalFailures };
  }

  private async emit(kind: RecoverySignalKind, tenantId: string, code: string, personId?: string): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    try {
      await sink.emit(recoverySignalOf(kind, tenantId, code, Date.now(), personId === undefined ? {} : { person_id: personId }));
    } catch {
      this.signalFailures += 1;
    }
  }

  /** Leser adressen en kontaktrad peker på. Nøkkelnavnet MÅ høre til nøyaktig (tenant, person) (leserens sperre; databasen har det samme som CHECK). Kaster aldri; `null` = ikke leselig, ikke bundet eller ugyldig form. */
  private async addressOf(tenantId: string, row: ContactRow): Promise<RedactedValue | null> {
    if (!isRecoveryContactSecretKeyFor(tenantId, row.person_id, row.secret_key)) return null;
    try {
      const read = await this.options.secrets.read(row.secret_path, row.secret_key);
      if (read.status !== "found" || !recoveryAddressValid(row.channel_kind, read.value)) return null;
      return new RedactedValue(read.value.trim());
    } catch {
      return null;
    }
  }

  private async load(tenantId: string, contactId: string): Promise<ContactRow | null> {
    if (!isValidTenantIdInput(tenantId) || typeof contactId !== "string") return null;
    return withTenantTransaction(this.options.pool, tenantId, async (client) =>
      ((await client.query(`SELECT ${COLUMNS} FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2`, [tenantId, contactId])).rows[0] as ContactRow | undefined) ?? null
    );
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // register / bytte
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Registrerer en kontakt (pekeren). Finnes ingen aktiv kontakt (og ingen er fjernet siste 24 timer) blir den `pending_test` (aktiv først etter en bekreftet test). Ellers er dette et BYTTE: den nye blir `pending_change` (24 timers nedkjøling fra databasens klokke), og den GAMLE kontakten (den aktive, eller
   * den som ble fjernet siste 24 timer) varsles med en engangskode for å avbryte; databasen får bevis for varselet først etter en vellykket levering. Pekeren må vise til en LESBAR verdi med riktig form, nøkkelnavnet må være avledet av (tenant, person, plass), og kanaltypen må være plattformkanalens (én legitimasjon).
   * `actor_ref` er `person:<id>` eller `system:<kilde>` (hvem som gjorde det; positivt mønster).
   */
  async register(input: { readonly tenant_id: string; readonly person_id: string; readonly kind: RecoveryChannelKind; readonly secret_path: string; readonly secret_key: string; readonly actor_ref: string }): Promise<RegisterContactOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || !isStoredId(input.person_id) || (input.kind !== "sms" && input.kind !== "telegram")
      || !RECOVERY_SECRET_PATH_RE.test(input.secret_path) || input.secret_path.length > 200 || !RECOVERY_SECRET_KEY_RE.test(input.secret_key) || !isRecoveryContactSecretKeyFor(input.tenant_id, input.person_id, input.secret_key)
      || !/^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$/.test(input.actor_ref)) return { ok: false, code: "input_invalid" };
    const candidate: ContactRow = { contact_id: "", person_id: input.person_id, channel_kind: input.kind, secret_path: input.secret_path, secret_key: input.secret_key, state: "pending_test" };
    if ((await this.addressOf(input.tenant_id, candidate)) === null) return { ok: false, code: "contact_unreadable" };
    let platformKind: string | undefined;
    try {
      const resolved = await this.options.channel.resolve();
      if (resolved.status !== "configured") return { ok: false, code: "channel_unavailable" };
      platformKind = resolved.config.kind;
    } catch {
      return { ok: false, code: "channel_unavailable" };
    }
    if (platformKind !== input.kind) return { ok: false, code: "channel_kind_mismatch" };

    const contactId = newContactId();
    const changeToken = newRecoveryCancelToken();
    const changeHash = hashRecoveryCancelToken(changeToken) as string;
    let previous: ContactRow | null = null;
    try {
      previous = await withTenantTransaction(this.options.pool, input.tenant_id, async (client) => {
        const active = (await client.query(`SELECT ${COLUMNS} FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active' FOR UPDATE`, [input.tenant_id, input.person_id])).rows[0] as ContactRow | undefined;
        // A-L1: en kontakt som var aktiv og er fjernet siste 24 timer gjør en ny registrering til et BYTTE (aldri en omvei rundt nedkjølingen og varselet).
        const removed = active !== undefined ? undefined
          : (await client.query(
            `SELECT ${COLUMNS} FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'removed' AND activated_at IS NOT NULL AND removed_at > clock_timestamp() - interval '24 hours' ORDER BY removed_at DESC LIMIT 1`,
            [input.tenant_id, input.person_id]
          )).rows[0] as ContactRow | undefined;
        const predecessor = active ?? removed;
        // Fiks-runde 2, B-L2: en NY kontakt MÅ ligge under en ANNEN plass enn forgjengeren (aktiv, eller fjernet siste 24 timer). Hemmelighetsnavnet er plassen: en ny verdi under samme navn ville overskrevet den gamle adressen, og bytte-varselet gikk til den NYE adressen.
        if (predecessor !== undefined && predecessor.secret_key === input.secret_key) throw new SameSlot();
        if (predecessor === undefined) {
          await client.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [input.tenant_id, contactId, input.person_id, input.kind, input.secret_path, input.secret_key, input.actor_ref]);
        } else {
          await client.query(
            `INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, activate_after, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending_change', $7, $8, now() + interval '24 hours', $9)`,
            [input.tenant_id, contactId, input.person_id, input.kind, input.secret_path, input.secret_key, predecessor.contact_id, changeHash, input.actor_ref]
          );
        }
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: input.person_id }, {
          type: RECOVERY_AUDIT_TYPES.contact_changed, decision: "ALLOW", reason: predecessor === undefined ? "contact_registered" : "contact_change_requested",
          payload: { state: predecessor === undefined ? "pending_test" : "pending_change", kind: input.kind, contact_id: contactId }
        });
        return predecessor ?? null;
      });
    } catch (err) {
      if (err instanceof SameSlot) return { ok: false, code: "same_slot" };
      if ((err as { code?: string }).code === "23505") return { ok: false, code: "pending_exists" };
      return { ok: false, code: "rejected_by_database" };
    }
    if (previous === null) {
      await this.emit("contact_changed", input.tenant_id, "contact_registered", input.person_id);
      return { ok: true, contact_id: contactId, state: "pending_test" };
    }
    // BYTTE: den GAMLE kontakten MÅ varsles (med koden for å avbryte). Lykkes det ikke, avvises byttet.
    const delivered = await this.notifyOldContact(input.tenant_id, previous, contactId, changeToken);
    if (!delivered) {
      await this.removeRow(input.tenant_id, contactId, "pending_change");
      return { ok: false, code: "old_contact_not_notified" };
    }
    // Beviset i databasen (databasens klokke), men KUN hvis koden vi leverte fortsatt er den gjeldende (en tick() som sendte på nytt har byttet koden og setter beviset selv).
    await withTenantTransaction(this.options.pool, input.tenant_id, (client) =>
      client.query("UPDATE recovery_contacts SET old_contact_notified_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND old_contact_notified_at IS NULL AND change_token_hash = $3", [input.tenant_id, contactId, changeHash])
    ).catch(() => undefined);
    await this.emit("contact_changed", input.tenant_id, "contact_change_requested", input.person_id);
    return { ok: true, contact_id: contactId, state: "pending_change" };
  }

  /** Leverer bytte-varselet (med avbrytskoden) til den gamle kontakten. `false` = den gamle kontakten kunne ikke nås (ikke leselig, ikke bundet, eller levering feilet). */
  private async notifyOldContact(tenantId: string, previous: ContactRow, contactId: string, changeToken: string): Promise<boolean> {
    const oldAddress = await this.addressOf(tenantId, previous);
    if (oldAddress === null) return false;
    const text = renderRecoveryContactChangeMessage({ tenant_id: tenantId, occurred_at: new Date().toISOString(), cancel_token: changeToken, contact_id: contactId });
    const result = await this.options.notifier.deliver({ role: "subject", contact_id: previous.contact_id, kind: previous.channel_kind, address: oldAddress }, text);
    return result.ok;
  }

  private async removeRow(tenantId: string, contactId: string, from: string): Promise<boolean> {
    return withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2 AND state = $3", [tenantId, contactId, from]);
      return (moved.rowCount ?? 0) === 1;
    });
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // test med bekreftelse
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Sender en testmelding med en NY engangskode til den ventende kontakten (kun hashen lagres). En feil er en kode, aldri stillhet; koden kan sendes på nytt, men høyst 3 ganger per time per kontakt (databasen har samme tak): en kjede av utsendelser er en SMS-flom mot kontakten.
   */
  async sendTest(tenantId: string, contactId: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: ContactDenial }> {
    const row = await this.load(tenantId, contactId);
    if (row === null) return { ok: false, code: "not_found" };
    if (row.state !== "pending_test" && row.state !== "pending_change") return { ok: false, code: "not_pending" };
    const address = await this.addressOf(tenantId, row);
    if (address === null) return { ok: false, code: "contact_unreadable" };
    const code = newContactTestCode();
    let counted: boolean;
    try {
      counted = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const result = await client.query(
          `UPDATE recovery_contacts SET test_code_hash = $3, test_sent_at = clock_timestamp(),
                  test_sends_in_window = CASE WHEN test_send_window_start IS NULL OR clock_timestamp() - test_send_window_start >= interval '1 hour' THEN 1 ELSE test_sends_in_window + 1 END
            WHERE tenant_id = $1 AND contact_id = $2 AND state IN ('pending_test', 'pending_change')
              AND (test_send_window_start IS NULL OR clock_timestamp() - test_send_window_start >= interval '1 hour' OR test_sends_in_window < $4)`,
          [tenantId, contactId, sha256(`${code}:${contactId}`), RECOVERY_CONTACT_TEST_SEND_MAX]
        );
        return (result.rowCount ?? 0) === 1;
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
    if (!counted) return { ok: false, code: "rate_limited" };
    const result = await this.options.notifier.deliver({ role: "subject", contact_id: contactId, kind: row.channel_kind, address }, renderRecoveryContactTestMessage(code));
    return result.ok ? { ok: true } : { ok: false, code: "send_failed" };
  }

  /**
   * Bekrefter testkoden. `pending_test` blir `active` med en gang. `pending_change` får `test_confirmed_at` og blir aktiv når nedkjølingen er utløpt og varselet til den gamle kontakten er bevist (`tick`). Feil kode, utløpt kode (15 min) og ingen sendt test gir hver sin kode; koden sammenlignes som hash.
   * Forsøksgrenser (databasebakte): høyst 5 gale koder per time per kontakt (deretter `rate_limited` uten å se på koden), og den 10. gale koden gjør kontakten terminal (`removed`; `attempts_exhausted`).
   */
  async confirmTest(tenantId: string, contactId: string, code: unknown): Promise<{ readonly ok: true; readonly state: "active" | "pending_change" } | { readonly ok: false; readonly code: ContactDenial }> {
    if (typeof code !== "string" || !RECOVERY_CONTACT_TEST_CODE_RE.test(code)) return { ok: false, code: "code_invalid" };
    if (!isValidTenantIdInput(tenantId)) return { ok: false, code: "not_found" };
    let exhausted: string | null = null;
    try {
      const outcome = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const row = (await client.query(
          `SELECT contact_id, person_id, state, test_code_hash, (test_sent_at IS NOT NULL AND clock_timestamp() - test_sent_at <= make_interval(secs => $3::int)) AS fresh,
                  (test_bad_window_start IS NOT NULL AND clock_timestamp() - test_bad_window_start < interval '1 hour' AND test_bad_in_window >= $4) AS window_full
             FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2 FOR UPDATE`,
          [tenantId, contactId, RECOVERY_CONTACT_TEST_CODE_TTL_MS / 1000, RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX]
        )).rows[0] as { contact_id: string; person_id: string; state: string; test_code_hash: string | null; fresh: boolean; window_full: boolean } | undefined;
        if (row === undefined) return { ok: false as const, code: "not_found" as const };
        if (row.state !== "pending_test" && row.state !== "pending_change") return { ok: false as const, code: "not_pending" as const };
        if (row.window_full) return { ok: false as const, code: "rate_limited" as const };
        if (row.test_code_hash === null) return { ok: false as const, code: "no_test_sent" as const };
        if (!row.fresh) return { ok: false as const, code: "code_expired" as const };
        if (sha256(`${code}:${contactId}`) !== row.test_code_hash) {
          // En gal kode teller (vindu og total); den 10. gjør kontakten terminal. Transaksjonen COMMITTER tellingen.
          const counted = (await client.query(
            `UPDATE recovery_contacts SET test_bad_codes = test_bad_codes + 1,
                    test_bad_in_window = CASE WHEN test_bad_window_start IS NULL OR clock_timestamp() - test_bad_window_start >= interval '1 hour' THEN 1 ELSE test_bad_in_window + 1 END,
                    state = CASE WHEN test_bad_codes + 1 >= $3 THEN 'removed' ELSE state END
              WHERE tenant_id = $1 AND contact_id = $2 AND state IN ('pending_test', 'pending_change') RETURNING state`,
            [tenantId, contactId, RECOVERY_CONTACT_TEST_BAD_TOTAL_MAX]
          )).rows[0] as { state: string } | undefined;
          if (counted?.state === "removed") {
            await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_changed, decision: "DENY", reason: "contact_attempts_exhausted", payload: { state: "removed", contact_id: contactId } });
            exhausted = row.person_id;
            return { ok: false as const, code: "attempts_exhausted" as const };
          }
          return { ok: false as const, code: "code_invalid" as const };
        }
        if (row.state === "pending_test") {
          await client.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2", [tenantId, contactId]);
          await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_activated, decision: "ALLOW", reason: "contact_activated", payload: { state: "active", contact_id: contactId } });
          return { ok: true as const, state: "active" as const };
        }
        await client.query("UPDATE recovery_contacts SET test_confirmed_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2", [tenantId, contactId]);
        return { ok: true as const, state: "pending_change" as const };
      });
      if (exhausted !== null) await this.emit("contact_changed", tenantId, "contact_attempts_exhausted", exhausted);
      return outcome;
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // avbryt bytte, fjern, aktiver
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Den GAMLE kontaktens engangskode avbryter et pågående bytte: den nye kontakten fjernes. Samme svar for feil kode, brukt kode og ukjent kontakt (ingen orakel). Innløsningsveier: `POST /recovery/contact/cancel` og `recovery.sh contact-cancel-change`. */
  async cancelChange(input: { readonly tenant_id: string; readonly contact_id: string; readonly token: unknown }): Promise<{ readonly ok: boolean }> {
    const hash = hashRecoveryCancelToken(input.token);
    if (hash === null || !isValidTenantIdInput(input.tenant_id) || typeof input.contact_id !== "string") return { ok: false };
    const row = await withTenantTransaction(this.options.pool, input.tenant_id, async (client) => {
      const moved = await client.query(
        "UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND change_token_hash = $3 RETURNING person_id",
        [input.tenant_id, input.contact_id, hash]
      );
      const found = moved.rows[0] as { person_id: string } | undefined;
      if (found === undefined) return null;
      await writeAudit(client, { tenant_id: input.tenant_id, person_id: found.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_change_cancelled, decision: "ALLOW", reason: "contact_change_cancelled", payload: { state: "removed", contact_id: input.contact_id } });
      return found;
    });
    if (row === null) return { ok: false };
    await this.emit("contact_change_cancelled", input.tenant_id, "contact_change_cancelled", row.person_id);
    return { ok: true };
  }

  /** Eieren av kontakten (autentisert) eller operatøren fjerner en kontakt (ventende eller aktiv). En fjernet AKTIV kontakt gjør en ny registrering siste 24 timer til et bytte (A-L1). */
  async remove(tenantId: string, contactId: string): Promise<{ readonly ok: boolean }> {
    if (!isValidTenantIdInput(tenantId) || typeof contactId !== "string") return { ok: false };
    const row = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2 AND state IN ('pending_test', 'pending_change', 'active') RETURNING person_id", [tenantId, contactId]);
      const found = moved.rows[0] as { person_id: string } | undefined;
      if (found === undefined) return null;
      await writeAudit(client, { tenant_id: tenantId, person_id: found.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_changed, decision: "ALLOW", reason: "contact_removed", payload: { state: "removed", contact_id: contactId } });
      return found;
    });
    if (row === null) return { ok: false };
    await this.emit("contact_changed", tenantId, "contact_removed", row.person_id);
    return { ok: true };
  }

  /**
   * Fremdriften som ikke utløses av en forespørsel (periodisk, ca. hvert minutt; idempotent og trygg å kjøre parallelt):
   *  (1) et bytte hvis varsel til den gamle kontakten ikke er bevist (prosessen døde før levering, eller den feilet) får varselet SENDT PÅ NYTT med en ny kode (den første ble aldri levert), tidligst 2 minutter etter opprettelsen;
   *  (2) et bytte hvis nedkjøling er utløpt (databasens klokke), testen er bekreftet OG varselet er bevist aktiveres: den gamle blir `superseded` og den nye `active` i SAMME transaksjon, og treffer ikke «ny -> active» nøyaktig én rad rulles HELE transaksjonen tilbake (aldri en tenant uten aktiv kontakt).
   * Tenantene kommer fra katalogen (høyst 1000: `catalog_capped` viser at taket er nådd; paginering er DEFERRED fordi katalogfunksjonen ikke har en markør).
   */
  async tick(): Promise<{ readonly activated: number; readonly notified: number; readonly tenants: number; readonly catalog_capped: boolean }> {
    const catalog = await this.options.pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [RECOVERY_CONTACT_TICK_CATALOG_CAP]);
    let activated = 0;
    let notified = 0;
    for (const { tenant_id: tenantId } of catalog.rows) {
      const unnotified = await withTenantTransaction(this.options.pool, tenantId, async (client) =>
        (await client.query(
          `SELECT n.contact_id, n.person_id, n.supersedes_contact_id FROM recovery_contacts n
            WHERE n.tenant_id = $1 AND n.state = 'pending_change' AND n.old_contact_notified_at IS NULL AND n.created_at < clock_timestamp() - make_interval(secs => $2::int) ORDER BY n.created_at LIMIT 20`,
          [tenantId, RECOVERY_CONTACT_NOTIFY_RETRY_AFTER_S]
        )).rows as Array<{ contact_id: string; person_id: string; supersedes_contact_id: string }>
      );
      for (const item of unnotified) {
        if (await this.resendChangeNotice(tenantId, item)) notified += 1;
      }
      const ready = await withTenantTransaction(this.options.pool, tenantId, async (client) =>
        (await client.query(
          `SELECT contact_id, person_id, supersedes_contact_id FROM recovery_contacts
            WHERE tenant_id = $1 AND state = 'pending_change' AND test_confirmed_at IS NOT NULL AND old_contact_notified_at IS NOT NULL AND activate_after <= clock_timestamp() ORDER BY activate_after LIMIT 50`, [tenantId]
        )).rows as Array<{ contact_id: string; person_id: string; supersedes_contact_id: string }>
      );
      for (const item of ready) {
        const done = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
          // Den gamle avløses først (den fjernede gamle har ingen aktiv rad å avløse: 0 rader er lovlig); så MÅ «ny -> active» treffe nøyaktig én rad, ellers rulles alt tilbake (A-L2).
          await client.query("UPDATE recovery_contacts SET state = 'superseded' WHERE tenant_id = $1 AND contact_id = $2 AND state = 'active'", [tenantId, item.supersedes_contact_id]);
          const moved = await client.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND activate_after <= clock_timestamp() AND test_confirmed_at IS NOT NULL AND old_contact_notified_at IS NOT NULL", [tenantId, item.contact_id]);
          if ((moved.rowCount ?? 0) !== 1) throw new ContactRaced();
          await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_activated, decision: "ALLOW", reason: "contact_change_activated", payload: { state: "active", contact_id: item.contact_id } });
          return true;
        }).catch(() => false);
        if (done) {
          activated += 1;
          await this.emit("contact_changed", tenantId, "contact_change_activated", item.person_id);
        }
      }
    }
    return { activated, notified, tenants: catalog.rows.length, catalog_capped: catalog.rows.length >= RECOVERY_CONTACT_TICK_CATALOG_CAP };
  }

  /** Sender bytte-varselet på nytt med en NY kode (den forrige ble aldri levert: databasen tillater kun et kodebytte mens beviset mangler) og setter beviset etter levering. `false` = ikke levert (prøves igjen neste sveip). */
  private async resendChangeNotice(tenantId: string, item: { contact_id: string; person_id: string; supersedes_contact_id: string }): Promise<boolean> {
    const previous = await this.load(tenantId, item.supersedes_contact_id);
    if (previous === null) return false;
    const token = newRecoveryCancelToken();
    const hash = hashRecoveryCancelToken(token) as string;
    try {
      const replaced = await withTenantTransaction(this.options.pool, tenantId, async (client) =>
        ((await client.query("UPDATE recovery_contacts SET change_token_hash = $3 WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND old_contact_notified_at IS NULL", [tenantId, item.contact_id, hash])).rowCount ?? 0) === 1
      );
      if (!replaced) return false;
    } catch {
      return false;
    }
    if (!(await this.notifyOldContact(tenantId, previous, item.contact_id, token))) return false;
    try {
      return await withTenantTransaction(this.options.pool, tenantId, async (client) =>
        ((await client.query("UPDATE recovery_contacts SET old_contact_notified_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND old_contact_notified_at IS NULL AND change_token_hash = $3", [tenantId, item.contact_id, hash])).rowCount ?? 0) === 1
      );
    } catch {
      return false;
    }
  }
}
