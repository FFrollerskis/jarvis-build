import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  RECOVERY_CONTACT_TEST_CODE_RE,
  RECOVERY_SECRET_KEY_RE,
  RECOVERY_SECRET_PATH_RE,
  hashRecoveryCancelToken,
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
 * å ENDRE en kontakt er selv en høyrisikohandling: den nye kontakten blir `pending_change` (databasen setter nedkjølingen til 24 timer fra SIN klokke), den GAMLE kontakten varsles med en engangskode for å avbryte byttet (kun hash lagres), og først etter at nedkjølingen er utløpt OG testen er bekreftet
 * avløser den nye den gamle. Kan den gamle kontakten ikke varsles, avvises byttet (fail closed: aldri et bytte uten at den som eier den gamle kontakten har fått vite det). Alt er DORMANT bak `JARVIS_MC_RECOVERY`.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Testkoden (10 tegn Crockford, 50 bit) er gyldig i 15 minutter fra utsendelsen. */
export const RECOVERY_CONTACT_TEST_CODE_TTL_MS = 15 * 60_000;

export type ContactDenial =
  | "input_invalid" | "contact_unreadable" | "channel_kind_mismatch" | "channel_unavailable" | "pending_exists" | "old_contact_not_notified" | "not_found" | "not_pending" | "send_failed" | "code_invalid" | "code_expired" | "no_test_sent" | "rejected_by_database";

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

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const newContactId = (): string => `rcn-${randomUUID()}`;
/** 10 tegn Crockford base32 (50 bit) fra `randomBytes`: uten I, L, O, U (aldri forvekslet). */
export function newContactTestCode(): string {
  const bytes = randomBytes(10);
  let out = "";
  for (const byte of bytes) out += CROCKFORD[byte % 32];
  return out;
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

  /** Leser adressen en kontaktrad peker på. Kaster aldri; `null` = ikke leselig eller ugyldig form. */
  private async addressOf(row: ContactRow): Promise<RedactedValue | null> {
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
      ((await client.query("SELECT contact_id, person_id, channel_kind, secret_path, secret_key, state FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [tenantId, contactId])).rows[0] as ContactRow | undefined) ?? null
    );
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // register / bytte
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Registrerer en kontakt (pekeren). Finnes ingen aktiv kontakt blir den `pending_test` (aktiv først etter en bekreftet test). Finnes en aktiv, er dette et BYTTE: den nye blir `pending_change` (24 timers nedkjøling fra databasens klokke), og den GAMLE kontakten varsles med en engangskode for å avbryte. Pekeren
   * må vise til en LESBAR verdi med riktig form, og kanaltypen må være plattformkanalens (én legitimasjon). `actor_ref` er `person:<id>` eller `system:<kilde>` (hvem som gjorde det; positivt mønster).
   */
  async register(input: { readonly tenant_id: string; readonly person_id: string; readonly kind: RecoveryChannelKind; readonly secret_path: string; readonly secret_key: string; readonly actor_ref: string }): Promise<RegisterContactOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || !isStoredId(input.person_id) || (input.kind !== "sms" && input.kind !== "telegram")
      || !RECOVERY_SECRET_PATH_RE.test(input.secret_path) || input.secret_path.length > 200 || !RECOVERY_SECRET_KEY_RE.test(input.secret_key)
      || !/^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$/.test(input.actor_ref)) return { ok: false, code: "input_invalid" };
    const candidate: ContactRow = { contact_id: "", person_id: input.person_id, channel_kind: input.kind, secret_path: input.secret_path, secret_key: input.secret_key, state: "pending_test" };
    if ((await this.addressOf(candidate)) === null) return { ok: false, code: "contact_unreadable" };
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
    let previous: ContactRow | null = null;
    try {
      previous = await withTenantTransaction(this.options.pool, input.tenant_id, async (client) => {
        const active = (await client.query("SELECT contact_id, person_id, channel_kind, secret_path, secret_key, state FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active' FOR UPDATE", [input.tenant_id, input.person_id])).rows[0] as ContactRow | undefined;
        if (active === undefined) {
          await client.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [input.tenant_id, contactId, input.person_id, input.kind, input.secret_path, input.secret_key, input.actor_ref]);
        } else {
          await client.query(
            `INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, activate_after, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending_change', $7, $8, now() + interval '24 hours', $9)`,
            [input.tenant_id, contactId, input.person_id, input.kind, input.secret_path, input.secret_key, active.contact_id, hashRecoveryCancelToken(changeToken), input.actor_ref]
          );
        }
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: input.person_id }, {
          type: RECOVERY_AUDIT_TYPES.contact_changed, decision: "ALLOW", reason: active === undefined ? "contact_registered" : "contact_change_requested",
          payload: { state: active === undefined ? "pending_test" : "pending_change", kind: input.kind, contact_id: contactId }
        });
        return active ?? null;
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return { ok: false, code: "pending_exists" };
      return { ok: false, code: "rejected_by_database" };
    }
    if (previous === null) {
      await this.emit("contact_changed", input.tenant_id, "contact_registered", input.person_id);
      return { ok: true, contact_id: contactId, state: "pending_test" };
    }
    // BYTTE: den GAMLE kontakten MÅ varsles (med koden for å avbryte). Lykkes det ikke, avvises byttet.
    const oldAddress = await this.addressOf(previous);
    let notified = false;
    if (oldAddress !== null) {
      const text = renderRecoveryContactChangeMessage({ tenant_id: input.tenant_id, occurred_at: new Date().toISOString(), cancel_token: changeToken, contact_id: contactId });
      notified = (await this.options.notifier.deliver({ role: "subject", contact_id: previous.contact_id, kind: previous.channel_kind, address: oldAddress }, text)).ok;
    }
    if (!notified) {
      await this.removeRow(input.tenant_id, contactId, "pending_change");
      return { ok: false, code: "old_contact_not_notified" };
    }
    await this.emit("contact_changed", input.tenant_id, "contact_change_requested", input.person_id);
    return { ok: true, contact_id: contactId, state: "pending_change" };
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

  /** Sender en testmelding med en NY engangskode til den ventende kontakten (kun hashen lagres). En feil er en kode, aldri stillhet; koden kan sendes på nytt. */
  async sendTest(tenantId: string, contactId: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: ContactDenial }> {
    const row = await this.load(tenantId, contactId);
    if (row === null) return { ok: false, code: "not_found" };
    if (row.state !== "pending_test" && row.state !== "pending_change") return { ok: false, code: "not_pending" };
    const address = await this.addressOf(row);
    if (address === null) return { ok: false, code: "contact_unreadable" };
    const code = newContactTestCode();
    await withTenantTransaction(this.options.pool, tenantId, (client) =>
      client.query("UPDATE recovery_contacts SET test_code_hash = $3, test_sent_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2 AND state IN ('pending_test', 'pending_change')", [tenantId, contactId, sha256(`${code}:${contactId}`)])
    );
    const result = await this.options.notifier.deliver({ role: "subject", contact_id: contactId, kind: row.channel_kind, address }, renderRecoveryContactTestMessage(code));
    return result.ok ? { ok: true } : { ok: false, code: "send_failed" };
  }

  /**
   * Bekrefter testkoden. `pending_test` blir `active` med en gang. `pending_change` får `test_confirmed_at` og blir aktiv når nedkjølingen er utløpt (`tick`). Feil kode, utløpt kode (15 min) og ingen sendt test gir hver sin kode; koden sammenlignes som hash.
   */
  async confirmTest(tenantId: string, contactId: string, code: unknown): Promise<{ readonly ok: true; readonly state: "active" | "pending_change" } | { readonly ok: false; readonly code: ContactDenial }> {
    if (typeof code !== "string" || !RECOVERY_CONTACT_TEST_CODE_RE.test(code)) return { ok: false, code: "code_invalid" };
    if (!isValidTenantIdInput(tenantId)) return { ok: false, code: "not_found" };
    try {
      return await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const row = (await client.query(
          "SELECT contact_id, person_id, state, test_code_hash, (test_sent_at IS NOT NULL AND clock_timestamp() - test_sent_at <= make_interval(secs => $3::int)) AS fresh FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2 FOR UPDATE",
          [tenantId, contactId, RECOVERY_CONTACT_TEST_CODE_TTL_MS / 1000]
        )).rows[0] as { contact_id: string; person_id: string; state: string; test_code_hash: string | null; fresh: boolean } | undefined;
        if (row === undefined) return { ok: false as const, code: "not_found" as const };
        if (row.state !== "pending_test" && row.state !== "pending_change") return { ok: false as const, code: "not_pending" as const };
        if (row.test_code_hash === null) return { ok: false as const, code: "no_test_sent" as const };
        if (!row.fresh) return { ok: false as const, code: "code_expired" as const };
        if (sha256(`${code}:${contactId}`) !== row.test_code_hash) return { ok: false as const, code: "code_invalid" as const };
        if (row.state === "pending_test") {
          await client.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2", [tenantId, contactId]);
          await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_activated, decision: "ALLOW", reason: "contact_activated", payload: { state: "active", contact_id: contactId } });
          return { ok: true as const, state: "active" as const };
        }
        await client.query("UPDATE recovery_contacts SET test_confirmed_at = clock_timestamp() WHERE tenant_id = $1 AND contact_id = $2", [tenantId, contactId]);
        return { ok: true as const, state: "pending_change" as const };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // avbryt bytte, fjern, aktiver
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Den GAMLE kontaktens engangskode avbryter et pågående bytte: den nye kontakten fjernes. Samme svar for feil kode, brukt kode og ukjent kontakt (ingen orakel). */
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

  /** Eieren av kontakten (autentisert) eller operatøren fjerner en kontakt (ventende eller aktiv). */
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

  /** Aktiverer bytter hvis nedkjøling er utløpt (databasens klokke) OG testen er bekreftet: den gamle blir `superseded` og den nye `active` i SAMME transaksjon. Idempotent; kjøres periodisk. */
  async tick(): Promise<{ readonly activated: number }> {
    const catalog = await this.options.pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [1000]);
    let activated = 0;
    for (const { tenant_id: tenantId } of catalog.rows) {
      const ready = await withTenantTransaction(this.options.pool, tenantId, async (client) =>
        (await client.query(
          "SELECT contact_id, person_id, supersedes_contact_id FROM recovery_contacts WHERE tenant_id = $1 AND state = 'pending_change' AND test_confirmed_at IS NOT NULL AND activate_after <= clock_timestamp() ORDER BY activate_after LIMIT 50", [tenantId]
        )).rows as Array<{ contact_id: string; person_id: string; supersedes_contact_id: string }>
      );
      for (const item of ready) {
        const done = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
          await client.query("UPDATE recovery_contacts SET state = 'superseded' WHERE tenant_id = $1 AND contact_id = $2 AND state = 'active'", [tenantId, item.supersedes_contact_id]);
          const moved = await client.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2 AND state = 'pending_change' AND activate_after <= clock_timestamp() AND test_confirmed_at IS NOT NULL", [tenantId, item.contact_id]);
          if ((moved.rowCount ?? 0) !== 1) return false;
          await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.contact_activated, decision: "ALLOW", reason: "contact_change_activated", payload: { state: "active", contact_id: item.contact_id } });
          return true;
        }).catch(() => false);
        if (done) {
          activated += 1;
          await this.emit("contact_changed", tenantId, "contact_change_activated", item.person_id);
        }
      }
    }
    return { activated };
  }
}
