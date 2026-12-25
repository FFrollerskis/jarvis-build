import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  CONNECTION_ACTOR_RE, CONNECTION_CORRELATION_RE, CONNECTION_LIVE_STATUSES, connectionEventTypeFor, connectionOverlapWarnings, connectionReasonAllowed, connectionVerificationExpired, connectorToolIds, isConnectionId, isPersonDataClass,
  validateConnectionRegistration,
  type ConnectionEnvironment, type ConnectionEventType, type ConnectionMode, type ConnectionReasonCode, type ConnectionRow, type ConnectionSignalKind, type ConnectionSignalSink, type ConnectionStatus, type ConnectionWarning, type ConnectorCatalog
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { CONFIRMATION_IN_FLIGHT_SQL } from "../services/confirmation-store.ts";
import { containsSecret } from "../services/secret-scan.ts";
import { newConnectionId } from "./id.ts";
import { ConnectionInvalidator } from "./invalidation.ts";
import { seedProviderOnClient } from "./providers.ts";
import { CONNECTION_COLUMNS, connectionIdOfRaw, parseConnectionRow, reportInvalidConnection, toConnectionRow, type ConnectionInvalidSink } from "./store.ts";
import type { ConnectionDependentsReport, ConnectionInvalidationTarget, InvalidationReport } from "./types.ts";

/**
 * WP-MC6a (K3, K5): SKRIVESIDEN av tilkoblingsregisteret (`service_connections` + `service_connection_events`). Kjøres med ADMIN-pool (migrate-tjenesten/CLI): runtime-rollen har kun SELECT, og databasevaktene (migrasjon 175) gjelder uansett.
 * Hver operasjon er EN transaksjon med endringen, hendelsesraden (utsatt databasevakt krever den), revisjonsraden (`connection.*`, via den ene revisjonsskriveren) og, for en begrensende endring (`suspended`/`revoked`/`retired`), ventende bekreftelser som
 * utløper og en telling av berørte jobber; ETTER commit kjøres cache-sinkene (kun hvis denne prosessen har noen) og et signal sendes. INGEN verdi, lokator eller leverandørtekst lagres eller revideres.
 * All tekst som lagres (label, aktør, korrelasjon) er kort, mønsterbegrenset og skannes av den ENE hemmelighetsskanneren (`containsSecret`) + en formsjekk (ubrutt bokstav-/siffer-rad på 32 tegn eller mer): en verdi-lignende tekst avvises (`value_like`) uten å gjengis.
 *
 * Eier-suverenitet (D-41): registeret hindrer aldri eieren i å gjøre noe med SINE connectors uten at hen selv har registrert tilkoblingen; `degraded` (rotasjon/verifisering) er en måling og nekter aldri. En suspendering/tilbakekalling er eierens egen handling.
 */
export type ConnectionRegistryErrorCode =
  | "input_invalid" | "value_like" | "actor_invalid" | "correlation_invalid" | "reason_invalid" | "tenant_not_found" | "connection_not_found" | "transition_illegal" | "connector_unknown" | "connector_mode_mismatch"
  | "secret_ref_not_found" | "secret_ref_not_live" | "secret_ref_mismatch" | "secret_ref_required" | "not_verified" | "member_unusable" | "org_not_active" | "expiry_invalid" | "row_invalid" | "conflict";

export class ConnectionRegistryError extends Error {
  constructor(readonly code: ConnectionRegistryErrorCode, readonly problems: readonly string[] = []) {
    super(`connection_registry:${code}${problems.length > 0 ? `:${problems.join(",")}` : ""}`);
    this.name = "ConnectionRegistryError";
  }
}

export interface ConnectionRegistryOptions {
  readonly signals?: ConnectionSignalSink;
  readonly now?: () => Date;
  /** Connector-katalogen (kjent connector, kategori, verktøy-id-er til utløp av bekreftelser). Utelatt = kun mønsteret kontrolleres og ingen bekreftelser kobles til connectoren. */
  readonly catalog?: ConnectorCatalog;
  readonly newId?: () => string;
  /** Teller/logg for rader som ikke var fullt gyldige (en ugyldig tid er tolerert; en rad som ikke lar seg tolke hoppes over i lister): kun faste koder og id-er. */
  readonly onInvalid?: ConnectionInvalidSink;
  /** Cache-sinkene DENNE prosessen har (en CLI har ingen: pollerne i api/worker tar seg av resten via hendelseskøen). */
  readonly invalidator?: ConnectionInvalidator;
}

/** Resultatet av en registrering/lenking: raden og ADVARSLER (kun faste koder og id-er; aldri en sperre) når en annen rad for samme connector gjør at deny-wins stopper connectoren eller to rader konkurrerer. */
export interface ConnectionRegistration {
  readonly row: ConnectionRow;
  readonly warnings: readonly ConnectionWarning[];
}

export interface ConnectionChange {
  readonly row: ConnectionRow;
  readonly changed: boolean;
  /** Kun for en begrensende endring: hva som skjedde i SAMME transaksjon med ventende bekreftelser og berørte jobber. */
  readonly dependents: ConnectionDependentsReport | null;
  /** `null` = ikke kjørt i denne prosessen (ingen sinker; pollerne i api/worker gjør det via hendelseskøen). Ellers rapporten (`complete: false` = DELVIS, aldri stille ok). */
  readonly invalidation: InvalidationReport | null;
}

/** Utfallet av en org-bred handling: `skipped` = en tilkobling som ikke lenger kunne endres (allerede stoppet/avviklet), `failed` = en uventet feil på én rad (løkka fortsetter), `unreadable` = rader som ikke lot seg tolke og IKKE er nådd. */
export interface OrgWideOutcome {
  readonly matched: number;
  readonly changed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly unreadable: number;
}

/** Hva som skjedde med ÉN rad i en org-bred handling (kun til synlighet via `observe`). */
export type OrgWideRowOutcome = "changed" | "unchanged" | "skipped" | "failed";

export type ConnectionVerificationResult = { readonly outcome: "verified"; readonly expires_at: Date | null } | { readonly outcome: "failed" };

/** En lang, ubrutt bokstav-/siffer-rad er aldri en label eller en slug (rader i navn brytes av `_`, `-`, `.`). */
const LONG_RUN = /[A-Za-z0-9]{32,}/;
const valueLike = (text: string): boolean => containsSecret(text) || LONG_RUN.test(text);
const TEN_YEARS_MS = 10 * 366 * 86_400_000;

const RESTRICTING: readonly ConnectionStatus[] = ["suspended", "revoked", "retired"];
const isRestricting = (status: ConnectionStatus): status is "suspended" | "revoked" | "retired" => RESTRICTING.includes(status);

/** `person:<id>` (eier-handling) eller `system:<kilde>` -> personen i revisjonsraden (`system` for systemaktører). */
function auditPersonOf(actor: string): string {
  return actor.startsWith("person:") ? actor.slice("person:".length) : "system";
}

interface ChangeOp {
  readonly to: ConnectionStatus;
  readonly reason: ConnectionReasonCode;
  readonly actor: string;
  readonly correlation: string | undefined;
  readonly allowedFrom: readonly ConnectionStatus[];
  readonly auditType: "connection.activated" | "connection.degraded" | "connection.recovered" | "connection.suspended" | "connection.resumed" | "connection.revoked" | "connection.retired";
  readonly signal?: ConnectionSignalKind;
  /** `true`: er tilkoblingen allerede i til-status, er det en no-op (ingen ny hendelse), ikke en feil. */
  readonly noopIfAlready?: boolean;
  /** Avgjør til-status inne i transaksjonen (gjenopptakelse: tilbake til det den var før suspenderingen). */
  readonly resolveTarget?: (client: pg.PoolClient, row: ConnectionRow) => Promise<ConnectionStatus>;
  /** Forutsetninger som MÅ holde i transaksjonen (delegert medlem brukbart, verifisert, ...). */
  readonly beforeChange?: (client: pg.PoolClient, row: ConnectionRow, to: ConnectionStatus) => Promise<void>;
}

export class ConnectionRegistry {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly pool: pg.Pool, private readonly options: ConnectionRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => newConnectionId());
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- registrering

  /**
   * Registrerer en ny tilkobling (`pending`, `unverified`; aldri en verdi). Reglene er `validateConnectionRegistration` (modus/person/datakasse/finans/kjent connector) pluss en verdi-lignende-sjekk av label og omfang; databasen binder
   * secret_ref (SAMME tenant, levende, samme miljø og connector) og delegert person (brukbart medlem). En ai_provider-/delegert tilkobling med persondata seeder provider-verifiseringsradene for sin provider (idempotent). Samme label/person kolliderer
   * (`conflict`) så lenge den første lever.
   */
  async register(input: unknown, actor: string, correlation?: string): Promise<ConnectionRow> {
    return (await this.registerWithWarnings(input, actor, correlation)).row;
  }

  /**
   * `register` + ADVARSLER (F1, deny-wins): finnes det allerede en annen levende rad for samme (tenant, miljø, connector, modus), eller en `revoked`/`suspended` rad som stopper connectoren i dette omfanget, melder resultatet det (`warnings`; aldri en blokkering, og
   * aldri noe annet enn faste koder og id-er). CLI-en skriver dem som ADVARSEL.
   */
  async registerWithWarnings(input: unknown, actor: string, correlation?: string): Promise<ConnectionRegistration> {
    this.checkActor(actor, correlation);
    const validated = validateConnectionRegistration(input, this.options.catalog);
    if (!validated.ok) {
      const connectorProblem = validated.problems.find((p) => p === "connector_unknown" || p === "connector_mode_mismatch");
      if (connectorProblem !== undefined && validated.problems.length === 1) throw new ConnectionRegistryError(connectorProblem);
      throw new ConnectionRegistryError("input_invalid", validated.problems);
    }
    const v = validated.value;
    if (valueLike(v.account_label) || v.scopes.some((s) => valueLike(s))) throw new ConnectionRegistryError("value_like");
    const id = this.newId();
    if (!isConnectionId(id)) throw new ConnectionRegistryError("input_invalid", ["id_invalid"]);
    try {
      return await withTenantTransaction(this.pool, v.tenant_id, async (client) => {
        await client.query(
          `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, scopes, data_class, delegated_person_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [id, v.tenant_id, v.environment, v.mode, v.connector_id, v.account_label, v.secret_ref_id, [...v.scopes], v.data_class, v.delegated_person_id, actor]
        );
        await this.insertEvent(client, v.tenant_id, id, "registered", null, "pending", "registered", actor, correlation);
        let providersSeeded = 0;
        if ((v.mode === "ai_provider" || v.mode === "delegated_user") && isPersonDataClass(v.data_class)) {
          providersSeeded = await seedProviderOnClient(client, { tenant_id: v.tenant_id, provider: v.connector_id, actor, ...(correlation !== undefined ? { correlation } : {}) });
        }
        await writeAudit(client, { tenant_id: v.tenant_id, person_id: auditPersonOf(actor) }, {
          type: "connection.registered", decision: "ALLOW",
          payload: {
            connection_id: id, environment: v.environment, mode: v.mode, connector_id: v.connector_id, data_class: v.data_class, scopes: v.scopes.length, linked: v.secret_ref_id !== null,
            delegated: v.delegated_person_id !== null, provider_verifications_seeded: providersSeeded, actor
          }
        });
        const res = await client.query(`SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND connection_id = $2`, [v.tenant_id, id]);
        const row = toConnectionRow(res.rows[0] as Record<string, unknown>);
        return { row, warnings: await this.overlapWarnings(client, row) };
      });
    } catch (err) {
      throw err instanceof ConnectionRegistryError ? err : this.mapDbError(err);
    }
  }

  /**
   * Knytter tilkoblingen til et secret_ref (MC5b) i SAMME tenant: settes første gang (`secret_ref_linked`) eller byttes (`secret_ref_replaced`); aldri fjernes. Databasevakten krever at refet er levende (aldri tilbakekalt/avviklet), i samme miljø og, når det oppgir en connector,
   * for SAMME connector. Samme ref som nå er en no-op. Gjelder kun ikke-terminale tilkoblinger. Rotasjonsstatusen speiles som `degraded` KUN som måling av sveipet (aldri en sperre).
   * BYTTE av ref (`secret_ref_replaced`, L1): et nytt ref er aldri verifisert, så en `verified` verifisering settes til `expired` (samme transaksjon, egen hendelse `verification_expired`); den må gjøres på nytt (`verify`). `unverified` kan databasevakten aldri sette tilbake til, og
   * `expired` krever uendrede tider; derfor `expired`. Det er en måling (sveipet degraderer en aktiv rad), aldri en sperre. `warnings` følger `registerWithWarnings`.
   */
  async link(
    tenantId: string, connectionId: string, secretRefId: string, actor: string, correlation?: string
  ): Promise<{ readonly row: ConnectionRow; readonly changed: boolean; readonly warnings: readonly ConnectionWarning[] }> {
    this.checkActor(actor, correlation);
    if (!isConnectionId(connectionId)) throw new ConnectionRegistryError("connection_not_found");
    let outcome: { readonly row: ConnectionRow; readonly changed: boolean; readonly warnings: readonly ConnectionWarning[]; readonly verificationExpired: boolean };
    try {
      outcome = await withTenantTransaction(this.pool, tenantId, async (client) => {
        const row = await this.lockRow(client, tenantId, connectionId);
        if (!CONNECTION_LIVE_STATUSES.includes(row.status)) throw new ConnectionRegistryError("transition_illegal", [`${row.status}>linked`]);
        if (row.secret_ref_id === secretRefId) return { row, changed: false, warnings: [], verificationExpired: false };
        const reason: ConnectionReasonCode = row.secret_ref_id === null ? "secret_ref_linked" : "secret_ref_replaced";
        const expireVerification = reason === "secret_ref_replaced" && row.verification_status === "verified";
        await client.query(
          expireVerification
            ? "UPDATE service_connections SET secret_ref_id = $1, verification_status = 'expired' WHERE tenant_id = $2 AND connection_id = $3"
            : "UPDATE service_connections SET secret_ref_id = $1 WHERE tenant_id = $2 AND connection_id = $3",
          [secretRefId, tenantId, connectionId]
        );
        await this.insertEvent(client, tenantId, connectionId, "linked", row.status, row.status, reason, actor, correlation);
        if (expireVerification) await this.insertEvent(client, tenantId, connectionId, "verification_expired", row.status, row.status, "verification_expired", actor, correlation);
        await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(actor) }, {
          type: "connection.linked", decision: "ALLOW", reason,
          payload: { connection_id: connectionId, environment: row.environment, connector_id: row.connector_id, secret_ref_id: secretRefId, replaced: row.secret_ref_id !== null, verification_expired: expireVerification, actor }
        });
        const after = await this.reload(client, tenantId, connectionId);
        return { row: after, changed: true, warnings: await this.overlapWarnings(client, after), verificationExpired: expireVerification };
      });
    } catch (err) {
      throw err instanceof ConnectionRegistryError ? err : this.mapDbError(err);
    }
    if (outcome.verificationExpired) await this.emit("verification_expired", outcome.row, "secret_ref_replaced");
    return { row: outcome.row, changed: outcome.changed, warnings: outcome.warnings };
  }

  /**
   * Registrerer RESULTATET av en verifisering (en probe via den eksisterende `ConnectorTransport`-stien, eller eierens egen kontroll): ingen leverandørkall gjøres her. `verified` (med en valgfri frist i fremtiden, høyst ti år frem) eller `failed`. En mislykket
   * verifisering av en `active` tilkobling gir i samme transaksjon `degraded` (måling, aldri en sperre). Samme resultat som nå er en no-op. Gjelder kun ikke-terminale tilkoblinger.
   */
  async recordVerification(tenantId: string, connectionId: string, result: ConnectionVerificationResult, actor: string, correlation?: string): Promise<ConnectionChange> {
    this.checkActor(actor, correlation);
    if (!isConnectionId(connectionId)) throw new ConnectionRegistryError("connection_not_found");
    const nowMs = this.now().getTime();
    let expiresIso: string | null = null;
    if (result.outcome === "verified" && result.expires_at !== null) {
      const ms = result.expires_at instanceof Date ? result.expires_at.getTime() : Number.NaN;
      if (!Number.isFinite(ms) || ms <= nowMs || ms > nowMs + TEN_YEARS_MS) throw new ConnectionRegistryError("expiry_invalid");
      expiresIso = new Date(ms).toISOString();
    }
    let outcome: { row: ConnectionRow; changed: boolean };
    try {
      outcome = await withTenantTransaction(this.pool, tenantId, async (client) => {
        const row = await this.lockRow(client, tenantId, connectionId);
        if (!CONNECTION_LIVE_STATUSES.includes(row.status)) throw new ConnectionRegistryError("transition_illegal", [`${row.status}>verification`]);
        if (result.outcome === "verified") {
          if (row.verification_status === "verified" && row.verification_expires_at === expiresIso) return { row, changed: false };
          await client.query("UPDATE service_connections SET verification_status = 'verified', verification_expires_at = $1 WHERE tenant_id = $2 AND connection_id = $3", [expiresIso, tenantId, connectionId]);
          await this.insertEvent(client, tenantId, connectionId, "verified", row.status, row.status, "verified", actor, correlation);
        } else {
          if (row.verification_status === "failed") return { row, changed: false };
          await client.query("UPDATE service_connections SET verification_status = 'failed' WHERE tenant_id = $1 AND connection_id = $2", [tenantId, connectionId]);
          await this.insertEvent(client, tenantId, connectionId, "verification_failed", row.status, row.status, "verification_failed", actor, correlation);
          if (row.status === "active") {
            await client.query("UPDATE service_connections SET status = 'degraded' WHERE tenant_id = $1 AND connection_id = $2", [tenantId, connectionId]);
            await this.insertEvent(client, tenantId, connectionId, "degraded", "active", "degraded", "verification_failed", actor, correlation);
          }
        }
        await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(actor) }, {
          type: "connection.verified", decision: result.outcome === "verified" ? "ALLOW" : "DENY", reason: result.outcome === "verified" ? "verified" : "verification_failed",
          payload: { connection_id: connectionId, environment: row.environment, connector_id: row.connector_id, outcome: result.outcome, expires: expiresIso !== null, actor }
        });
        return { row: await this.reload(client, tenantId, connectionId), changed: true };
      });
    } catch (err) {
      throw err instanceof ConnectionRegistryError ? err : this.mapDbError(err);
    }
    if (outcome.changed && result.outcome === "failed" && outcome.row.status === "degraded") await this.emit("degraded", outcome.row, "verification_failed");
    return { row: outcome.row, changed: outcome.changed, dependents: null, invalidation: null };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- statusoverganger

  /**
   * `pending -> active`. Krever et secret_ref (unntatt ai_provider) og en `verified` tilkobling; eieren kan UTTRYKKELIG aktivere en uverifisert tilkobling (`allowUnverified`, årsak `owner_decision`: D-41, ingen kunstig sperre for en suveren eier). En delegert tilkobling krever
   * at personens medlemskap er brukbart og organisasjonen aktiv.
   */
  async activate(tenantId: string, connectionId: string, actor: string, options: { allowUnverified?: boolean } = {}, correlation?: string): Promise<ConnectionChange> {
    const allowUnverified = options.allowUnverified === true;
    return this.change(tenantId, connectionId, {
      to: "active", reason: allowUnverified ? "owner_decision" : "verified", actor, correlation, allowedFrom: ["pending"], auditType: "connection.activated",
      beforeChange: async (client, row) => {
        if (row.secret_ref_id === null && row.mode !== "ai_provider") throw new ConnectionRegistryError("secret_ref_required");
        // L1: en verifisering med passert frist er ikke lenger en verifisering (sveipet har kanskje ikke gått ennå); kun eierens uttrykkelige `allowUnverified` (D-41) aktiverer uten gyldig verifisering.
        if (!allowUnverified && (row.verification_status !== "verified" || connectionVerificationExpired(row, this.now()))) throw new ConnectionRegistryError("not_verified");
        if (row.mode === "delegated_user") await this.assertDelegatedUsable(client, row);
      }
    });
  }

  /** `active -> degraded`: en MÅLING (rotasjon/tilbakekalt ref/verifisering), aldri en sperre. Allerede `degraded` er en no-op. Brukes av sveipet. */
  async markDegraded(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, { to: "degraded", reason, actor, correlation, allowedFrom: ["active"], auditType: "connection.degraded", signal: "degraded", noopIfAlready: true });
  }

  /** `degraded -> active`: målingen er ok igjen. Allerede `active` er en no-op. Brukes av sveipet. */
  async markRecovered(tenantId: string, connectionId: string, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, { to: "active", reason: "recovered", actor, correlation, allowedFrom: ["degraded"], auditType: "connection.recovered", noopIfAlready: true });
  }

  /** `pending|active|degraded -> suspended` (frys av ÉN tilkobling i ÉN organisasjon: andre organisasjoner og den globale fryseren er urørt). Gjenopptas med `resume`. Allerede suspendert er en no-op. */
  async suspend(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, { to: "suspended", reason, actor, correlation, allowedFrom: ["pending", "active", "degraded"], auditType: "connection.suspended", signal: "suspended", noopIfAlready: true });
  }

  /**
   * `suspended -> active` (eller `pending` hvis tilkoblingen aldri var aktivert). En delegert tilkobling krever at personens medlemskap er brukbart og organisasjonen aktiv NÅ (ellers `member_unusable`/`org_not_active`). En tilbakekalt tilkobling kommer aldri tilbake.
   */
  async resume(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, {
      to: "active", reason, actor, correlation, allowedFrom: ["suspended"], auditType: "connection.resumed",
      resolveTarget: async (client, row) => {
        if (row.status !== "suspended") return "active";
        const prior = await client.query(
          `SELECT from_status FROM service_connection_events WHERE tenant_id = $1 AND connection_id = $2 AND event_type = 'suspended' AND to_status = 'suspended' ORDER BY occurred_at DESC, event_id DESC LIMIT 1`, [tenantId, connectionId]
        );
        return (prior.rows[0] as { from_status?: string } | undefined)?.from_status === "pending" ? "pending" : "active";
      },
      beforeChange: async (client, row) => {
        if (row.mode === "delegated_user") await this.assertDelegatedUsable(client, row);
        await this.assertSecretRefLive(client, row);
      }
    });
  }

  /**
   * Tilbakekalling (`-> revoked`, endestasjon for bruk). Ventende bekreftelser for connectorens verktøy utløper og berørte jobber telles i SAMME transaksjon; cache-sinkene kjøres etter commit (kun i prosesser som har dem; ellers pollerne via hendelseskøen).
   * Gatewayen nekter nye kall umiddelbart (kontrollen leser registeret ved hvert kall). `reason` er en av de lukkede kodene for en tilbakekalling.
   */
  async revoke(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, { to: "revoked", reason, actor, correlation, allowedFrom: CONNECTION_LIVE_STATUSES, auditType: "connection.revoked", signal: "revoked", noopIfAlready: true });
  }

  /** Avvikling (`-> retired`, terminal): registreringen er slutt; labelen/personen frigis til en ny registrering. Sletter aldri en verdi. */
  async retire(tenantId: string, connectionId: string, reason: ConnectionReasonCode, actor: string, correlation?: string): Promise<ConnectionChange> {
    return this.change(tenantId, connectionId, { to: "retired", reason, actor, correlation, allowedFrom: [...CONNECTION_LIVE_STATUSES, "revoked"], auditType: "connection.retired", signal: "retired", noopIfAlready: true });
  }

  /** Verifiseringen er utløpt (`verified -> expired`, ikke-statushendelse). Brukes av sveipet; en måling, aldri en sperre. Allerede `expired` er en no-op. */
  async markVerificationExpired(tenantId: string, connectionId: string, actor: string, correlation?: string): Promise<ConnectionChange> {
    this.checkActor(actor, correlation);
    if (!isConnectionId(connectionId)) throw new ConnectionRegistryError("connection_not_found");
    let outcome: { row: ConnectionRow; changed: boolean };
    try {
      outcome = await withTenantTransaction(this.pool, tenantId, async (client) => {
        const row = await this.lockRow(client, tenantId, connectionId);
        if (!CONNECTION_LIVE_STATUSES.includes(row.status)) throw new ConnectionRegistryError("transition_illegal", [`${row.status}>verification_expired`]);
        if (row.verification_status === "expired") return { row, changed: false };
        if (row.verification_status !== "verified") throw new ConnectionRegistryError("transition_illegal", [`${row.verification_status}>expired`]);
        await client.query("UPDATE service_connections SET verification_status = 'expired' WHERE tenant_id = $1 AND connection_id = $2", [tenantId, connectionId]);
        await this.insertEvent(client, tenantId, connectionId, "verification_expired", row.status, row.status, "verification_expired", actor, correlation);
        await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(actor) }, {
          type: "connection.verified", decision: "DENY", reason: "verification_expired", payload: { connection_id: connectionId, environment: row.environment, connector_id: row.connector_id, outcome: "expired", actor }
        });
        return { row: await this.reload(client, tenantId, connectionId), changed: true };
      });
    } catch (err) {
      throw err instanceof ConnectionRegistryError ? err : this.mapDbError(err);
    }
    if (outcome.changed) await this.emit("verification_expired", outcome.row, "verification_expired");
    return { row: outcome.row, changed: outcome.changed, dependents: null, invalidation: null };
  }

  /**
   * Nødbrems for en hel organisasjon (`suspend`/`revoke` av ALLE levende tilkoblinger som treffer filteret; offboarding og lekkasje gjelder ofte hele tenanten). Hver tilkobling har sin egen transaksjon: ÉN som endres samtidig eller feiler avbryter aldri resten
   * (`skipped`/`failed` telles), så ingen tilkobling blir stående aktiv fordi en annen stoppet løkka. Rader som ikke lot seg tolke er IKKE nådd (`unreadable`): kalleren skal si det tydelig og gi en egen exit-kode.
   */
  async applyToOrg(
    filter: { tenant_id: string; action: "suspend" | "revoke"; reason: ConnectionReasonCode; environment?: ConnectionEnvironment; connector_id?: string; mode?: ConnectionMode }, actor: string, correlation?: string,
    observe?: (connection_id: string, outcome: OrgWideRowOutcome) => void
  ): Promise<OrgWideOutcome> {
    this.checkActor(actor, correlation);
    let unreadable = 0;
    const rows = await this.listOn(filter.tenant_id, { statuses: filter.action === "suspend" ? ["pending", "active", "degraded"] : CONNECTION_LIVE_STATUSES }, () => {
      unreadable += 1;
    });
    const matching = rows.filter(
      (r) => (filter.environment === undefined || r.environment === filter.environment) && (filter.connector_id === undefined || r.connector_id === filter.connector_id) && (filter.mode === undefined || r.mode === filter.mode)
    );
    // `observe` er kun til synlighet (CLI: hvilke id-er en nødbrems som feilet må tas én og én): en feil i den kan aldri stoppe løkka.
    const note = (connectionId: string, outcome: OrgWideRowOutcome): void => {
      try {
        observe?.(connectionId, outcome);
      } catch {
        // kun synlighet
      }
    };
    let changed = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of matching) {
      try {
        const res = filter.action === "suspend"
          ? await this.suspend(filter.tenant_id, row.connection_id, filter.reason, actor, correlation)
          : await this.revoke(filter.tenant_id, row.connection_id, filter.reason, actor, correlation);
        if (res.changed) changed += 1;
        note(row.connection_id, res.changed ? "changed" : "unchanged");
      } catch (err) {
        if (err instanceof ConnectionRegistryError && (err.code === "transition_illegal" || err.code === "connection_not_found")) {
          skipped += 1;
          note(row.connection_id, "skipped");
        } else {
          failed += 1;
          note(row.connection_id, "failed");
        }
      }
    }
    return { matched: matching.length, changed, skipped, failed, unreadable };
  }

  /**
   * Er alle tilkoblinger i organisasjonen tilbakekalt eller avviklet (ingen i `pending`/`active`/`degraded`/`suspended`), og er alle rader lesbare? Faktaet `connections_revoked` i org-livssyklusen (`offboarding -> archived`, HF3 §13.4) kan attesteres på dette:
   * porten MC2-livssyklusen kan lese. En rad som ikke lot seg tolke teller som IKKE tilbakekalt (fail closed).
   */
  async connectionsRevoked(tenantId: string): Promise<{ readonly revoked: boolean; readonly live: number; readonly unreadable: number }> {
    let unreadable = 0;
    const rows = await this.listOn(tenantId, {}, () => {
      unreadable += 1;
    });
    const live = rows.filter((r) => CONNECTION_LIVE_STATUSES.includes(r.status)).length;
    return { revoked: live === 0 && unreadable === 0, live, unreadable };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- lesing

  async get(tenantId: string, connectionId: string): Promise<ConnectionRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND connection_id = $2`, [tenantId, connectionId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? null : parseConnectionRow(row, this.options.onInvalid);
    });
  }

  /** Tenantens tilkoblinger. EN rad som ikke lar seg tolke hoppes over og meldes (`onInvalid`), den velter aldri hele listen. En ugyldig tid er tolerert og raden er med. */
  async list(tenantId: string, filter: { statuses?: readonly ConnectionStatus[]; environment?: ConnectionEnvironment; connector_id?: string; mode?: ConnectionMode } = {}): Promise<ConnectionRow[]> {
    return this.listOn(tenantId, filter, undefined);
  }

  async events(tenantId: string, connectionId: string): Promise<Array<{ event_type: string; from_status: string | null; to_status: string; reason_code: string; actor: string; correlation: string | null; occurred_at: string }>> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(
        "SELECT event_type, from_status, to_status, reason_code, actor, correlation, occurred_at FROM service_connection_events WHERE tenant_id = $1 AND connection_id = $2 ORDER BY occurred_at, event_id", [tenantId, connectionId]
      );
      return (res.rows as Array<Record<string, unknown>>).map((r) => ({
        event_type: String(r["event_type"]), from_status: r["from_status"] === null ? null : String(r["from_status"]), to_status: String(r["to_status"]), reason_code: String(r["reason_code"]), actor: String(r["actor"]),
        correlation: r["correlation"] === null ? null : String(r["correlation"]), occurred_at: new Date(r["occurred_at"] as string).toISOString()
      }));
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- internt

  private async listOn(tenantId: string, filter: { statuses?: readonly ConnectionStatus[]; environment?: ConnectionEnvironment; connector_id?: string; mode?: ConnectionMode }, onUnreadable: (() => void) | undefined): Promise<ConnectionRow[]> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 ORDER BY created_at, connection_id`, [tenantId]);
      const rows: ConnectionRow[] = [];
      for (const raw of res.rows as Record<string, unknown>[]) {
        try {
          rows.push(parseConnectionRow(raw, this.options.onInvalid));
        } catch {
          onUnreadable?.();
          reportInvalidConnection(this.options.onInvalid, { connection_id: connectionIdOfRaw(raw), kind: "row_invalid", columns: [] });
        }
      }
      return rows.filter(
        (r) => (filter.statuses === undefined || filter.statuses.includes(r.status)) && (filter.environment === undefined || r.environment === filter.environment) &&
          (filter.connector_id === undefined || r.connector_id === filter.connector_id) && (filter.mode === undefined || r.mode === filter.mode)
      );
    });
  }

  private checkActor(actor: string, correlation: string | undefined): void {
    if (typeof actor !== "string" || !CONNECTION_ACTOR_RE.test(actor) || valueLike(actor)) throw new ConnectionRegistryError("actor_invalid");
    if (correlation !== undefined && (typeof correlation !== "string" || !CONNECTION_CORRELATION_RE.test(correlation) || valueLike(correlation))) throw new ConnectionRegistryError("correlation_invalid");
  }

  private async lockRow(client: pg.PoolClient, tenantId: string, connectionId: string): Promise<ConnectionRow> {
    const cur = await client.query(`SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND connection_id = $2 FOR UPDATE`, [tenantId, connectionId]);
    const found = cur.rows[0] as Record<string, unknown> | undefined;
    if (found === undefined) throw new ConnectionRegistryError("connection_not_found");
    try {
      return parseConnectionRow(found, this.options.onInvalid);
    } catch {
      reportInvalidConnection(this.options.onInvalid, { connection_id: connectionIdOfRaw(found), kind: "row_invalid", columns: [] });
      throw new ConnectionRegistryError("row_invalid");
    }
  }

  private async reload(client: pg.PoolClient, tenantId: string, connectionId: string): Promise<ConnectionRow> {
    const after = await client.query(`SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND connection_id = $2`, [tenantId, connectionId]);
    return toConnectionRow(after.rows[0] as Record<string, unknown>);
  }

  /** Advarslene (F1) for `row` mot de ANDRE ikke-avviklede radene for samme (tenant, miljø, connector), i transaksjonens øyeblikksbilde. En rad som ikke lar seg tolke hoppes over (gaten behandler den som `row_invalid`); advarsler er veiledning og kan aldri velte en registrering. */
  private async overlapWarnings(client: pg.PoolClient, row: ConnectionRow): Promise<readonly ConnectionWarning[]> {
    const res = await client.query(
      `SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND environment = $2 AND connector_id = $3 AND connection_id <> $4 AND status <> 'retired' ORDER BY connection_id`,
      [row.tenant_id, row.environment, row.connector_id, row.connection_id]
    );
    const others: ConnectionRow[] = [];
    for (const raw of res.rows as Record<string, unknown>[]) {
      try {
        others.push(toConnectionRow(raw));
      } catch {
        // en rad som ikke lar seg tolke kan ikke vurderes her
      }
    }
    return connectionOverlapWarnings(row, others);
  }

  private async insertEvent(
    client: pg.PoolClient, tenantId: string, connectionId: string, type: ConnectionEventType, from: ConnectionStatus | null, to: ConnectionStatus, reason: ConnectionReasonCode, actor: string, correlation: string | undefined
  ): Promise<void> {
    if (!connectionReasonAllowed(type, reason)) throw new ConnectionRegistryError("reason_invalid");
    await client.query(
      `INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [`cev-${randomUUID()}`, tenantId, connectionId, type, from, to, reason, actor, correlation ?? null]
    );
  }

  /**
   * L2: det lenkede secret_ref-et må fortsatt være levende (`active`/`rotation_required`/`rotating`) NÅR en suspendert tilkobling gjenopptas. Databasevakten kontrollerer ref-et kun når `secret_ref_id` endres, så et ref som er tilbakekalt/avviklet mens tilkoblingen var suspendert
   * ville ellers gi en `active` rad med dødt ref. En tilkobling uten ref (ai_provider, ventende) har ingenting å kontrollere. Faste koder: `secret_ref_not_live` / `secret_ref_not_found`.
   */
  private async assertSecretRefLive(client: pg.PoolClient, row: ConnectionRow): Promise<void> {
    if (row.secret_ref_id === null) return;
    const res = await client.query("SELECT status FROM secret_refs WHERE tenant_id = $1 AND secret_ref_id = $2", [row.tenant_id, row.secret_ref_id]);
    const status = (res.rows[0] as { status?: unknown } | undefined)?.status;
    if (status === undefined) throw new ConnectionRegistryError("secret_ref_not_found");
    if (status !== "active" && status !== "rotation_required" && status !== "rotating") throw new ConnectionRegistryError("secret_ref_not_live");
  }

  /** Er den delegerte personens medlemskap brukbart NÅ (status active, innenfor vinduet) og organisasjonen aktiv (eller ikke org-styrt)? Ellers `member_unusable`/`org_not_active`. */
  private async assertDelegatedUsable(client: pg.PoolClient, row: ConnectionRow): Promise<void> {
    const res = await client.query(
      `SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired,
              (SELECT o.lifecycle_state FROM organizations o WHERE o.tenant_id = $2) AS lifecycle_state
         FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
      [row.delegated_person_id, row.tenant_id]
    );
    const m = res.rows[0] as { status: string; started: boolean; not_expired: boolean; lifecycle_state: string | null } | undefined;
    if (m === undefined || m.status !== "active" || m.started !== true || m.not_expired !== true) throw new ConnectionRegistryError("member_unusable");
    if (m.lifecycle_state !== null && m.lifecycle_state !== "active") throw new ConnectionRegistryError("org_not_active");
  }

  /**
   * K5 pkt. 1 og 2, i SAMME transaksjon som den begrensende endringen: (1) ventende (og godkjente-men-ikke-utførte) bekreftelsesobjekter for connectorens verktøy i organisasjonen utløper (`status = 'expired'`; for en delegert tilkobling kun personens egne);
   * (2) levende jobber (`tasks` created/running/paused) hvis kontrakt tillater connectorens verktøy telles (de endres IKKE: de nektes ved neste gatewaykall, ingen stille fortsettelse). Uten kjente verktøy-id-er (katalogen mangler) kan ingen av dem kobles til connectoren.
   */
  private async expireDependents(client: pg.PoolClient, row: ConnectionRow): Promise<ConnectionDependentsReport> {
    const toolIds = this.options.catalog === undefined ? [] : [...connectorToolIds(this.options.catalog, row.connector_id)];
    if (toolIds.length === 0) return { confirmations_expired: 0, jobs_affected: 0, tools_mapped: false };
    const person = row.delegated_person_id;
    const confirmations = await client.query(
      `UPDATE action_confirmations SET status = 'expired'
        WHERE tenant_id = $1 AND ((status IN ('pending', 'approved') AND consumed_at IS NULL AND executed_at IS NULL) OR (${CONFIRMATION_IN_FLIGHT_SQL})) AND tool_id = ANY($2::text[]) AND ($3::text IS NULL OR person_id = $3)`,
      [row.tenant_id, toolIds, person]
    );
    const jobs = await client.query(
      `SELECT count(*)::int AS n FROM tasks t
        WHERE t.tenant_id = $1 AND t.status IN ('created', 'running', 'paused') AND ($3::text IS NULL OR t.owner_person_id = $3)
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(t.contract->'allowed_tools') = 'array' THEN t.contract->'allowed_tools' ELSE '[]'::jsonb END) AS a(x) WHERE split_part(a.x, '.', 1) = ANY($2::text[]))`,
      [row.tenant_id, toolIds, person]
    );
    return { confirmations_expired: confirmations.rowCount ?? 0, jobs_affected: (jobs.rows[0] as { n: number }).n, tools_mapped: true };
  }

  private async change(tenantId: string, connectionId: string, op: ChangeOp): Promise<ConnectionChange> {
    this.checkActor(op.actor, op.correlation);
    if (!isConnectionId(connectionId)) throw new ConnectionRegistryError("connection_not_found");
    let result: { row: ConnectionRow; changed: boolean; dependents: ConnectionDependentsReport | null };
    try {
      result = await withTenantTransaction(this.pool, tenantId, async (client) => {
        const row = await this.lockRow(client, tenantId, connectionId);
        const to = op.resolveTarget === undefined ? op.to : await op.resolveTarget(client, row);
        if (row.status === to && op.noopIfAlready === true) return { row, changed: false, dependents: null };
        const type = connectionEventTypeFor(row.status, to);
        if (type === null || !op.allowedFrom.includes(row.status)) throw new ConnectionRegistryError("transition_illegal", [`${row.status}>${to}`]);
        if (!connectionReasonAllowed(type, op.reason)) throw new ConnectionRegistryError("reason_invalid");
        if (op.beforeChange !== undefined) await op.beforeChange(client, row, to);
        await client.query("UPDATE service_connections SET status = $1 WHERE tenant_id = $2 AND connection_id = $3", [to, tenantId, connectionId]);
        await this.insertEvent(client, tenantId, connectionId, type, row.status, to, op.reason, op.actor, op.correlation);
        const dependents = isRestricting(to) ? await this.expireDependents(client, row) : null;
        await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(op.actor) }, {
          type: op.auditType, decision: "ALLOW", reason: op.reason,
          payload: {
            connection_id: connectionId, environment: row.environment, mode: row.mode, connector_id: row.connector_id, from_status: row.status, to_status: to, actor: op.actor,
            ...(dependents !== null ? { confirmations_expired: dependents.confirmations_expired, jobs_affected: dependents.jobs_affected, tools_mapped: dependents.tools_mapped } : {})
          }
        });
        return { row: await this.reload(client, tenantId, connectionId), changed: true, dependents };
      });
    } catch (err) {
      throw err instanceof ConnectionRegistryError ? err : this.mapDbError(err);
    }
    let invalidation: InvalidationReport | null = null;
    if (result.changed && isRestricting(result.row.status)) invalidation = await this.invalidate(result.row, op.reason);
    if (result.changed && op.signal !== undefined) await this.emit(op.signal, result.row, op.reason);
    return { ...result, invalidation };
  }

  /** Cache-sinkene i DENNE prosessen (kun hvis den har noen), bundet i tid. En sink som feiler gjør tilbakekallingen SYNLIG som delvis: revisjon `connection.invalidation_partial` og signal; aldri et stille «ok». Kaster aldri. */
  private async invalidate(row: ConnectionRow, reason: ConnectionReasonCode): Promise<InvalidationReport | null> {
    const invalidator = this.options.invalidator;
    if (invalidator === undefined || invalidator.sinkNames.length === 0) return null;
    const target: ConnectionInvalidationTarget = {
      tenant_id: row.tenant_id, connection_id: row.connection_id, environment: row.environment, connector_id: row.connector_id, mode: row.mode, to_status: row.status as "suspended" | "revoked" | "retired", reason,
      tool_ids: this.options.catalog === undefined ? [] : [...connectorToolIds(this.options.catalog, row.connector_id)], secret_ref_id: row.secret_ref_id
    };
    const report = await invalidator.run(target);
    try {
      await withTenantTransaction(this.pool, row.tenant_id, async (client) => {
        await writeAudit(client, { tenant_id: row.tenant_id, person_id: "system" }, {
          type: report.complete ? "connection.invalidation_done" : "connection.invalidation_partial", decision: report.complete ? "ALLOW" : "DENY", reason: report.complete ? "invalidated" : "sink_failed",
          payload: { connection_id: row.connection_id, to_status: row.status, reason_code: reason, sinks: report.sinks.map((s) => ({ sink: s.sink, outcome: s.outcome })) }
        });
      });
    } catch {
      // revisjonen er best effort: en feil kan aldri endre noe
    }
    if (!report.complete) await this.emit("invalidation_partial", row, "sink_failed");
    return report;
  }

  /** Signaler leveres ETTER commit og kan aldri endre noe: en feil i mottakeren telles og ignoreres. */
  private async emit(kind: ConnectionSignalKind, row: ConnectionRow, code: string): Promise<void> {
    if (this.options.signals === undefined) return;
    try {
      await this.options.signals.emit({
        kind, tenant_id: row.tenant_id, at_ms: this.now().getTime(), code: code.replace(/[^a-z0-9_]/g, "_").slice(0, 64), connection_id: row.connection_id, connector_id: row.connector_id, environment: row.environment, mode: row.mode
      });
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }

  private mapDbError(err: unknown): ConnectionRegistryError {
    const e = err as { code?: unknown; message?: unknown; constraint?: unknown };
    const message = typeof e.message === "string" ? e.message : "";
    if (e.code === "23505") {
      // M1: KUN de to navngitte «levende label/person»-indeksene er en reell konflikt. Alle andre unikhetsbrudd (f.eks. `audit_events_pkey` etter en restore med sekvens bak radene) er en annen feil og må ikke mislabels som `conflict`:
      // de boble opp med KUN kode og navn på begrensningen (et katalognavn, aldri en verdi fra raden).
      if (e.constraint === "service_connections_live_label_uq" || e.constraint === "service_connections_live_delegated_uq") return new ConnectionRegistryError("conflict");
      throw new Error(`connection_registry_db_error:23505:${typeof e.constraint === "string" && /^[a-z0-9_]{1,63}$/.test(e.constraint) ? e.constraint : "unknown"}`);
    }
    if (e.code === "23503") {
      if (e.constraint === "service_connections_secret_ref_fk" || /secret_ref_not_found/.test(message)) return new ConnectionRegistryError("secret_ref_not_found");
      if (e.constraint === "service_connections_delegated_member_fk") return new ConnectionRegistryError("member_unusable");
      return new ConnectionRegistryError("tenant_not_found");
    }
    if (e.code === "23514") {
      if (/secret_ref_not_live/.test(message)) return new ConnectionRegistryError("secret_ref_not_live");
      if (/secret_ref_(environment|connector)_mismatch/.test(message)) return new ConnectionRegistryError("secret_ref_mismatch");
      if (/delegated_person_not_usable_member/.test(message)) return new ConnectionRegistryError("member_unusable");
      if (/status_transition_illegal|revoked_only_retires|retired_is_immutable/.test(message)) return new ConnectionRegistryError("transition_illegal");
      if (/verification_expiry_invalid/.test(message)) return new ConnectionRegistryError("expiry_invalid");
      return new ConnectionRegistryError("input_invalid", ["db_check"]);
    }
    // Alt annet (tilkobling, tidsavbrudd, rettigheter) bobler opp uendret: aldri en stille «ok».
    throw err;
  }
}
