import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  ROTATION_TRIGGERS, SECRET_REF_ACTOR_RE, SECRET_REF_CORRELATION_RE, SECRET_REF_REASON_CODES, isRotationTrigger, isSecretRefId, parseVaultLocator, rotationStatus, secretRefEventTypeFor, validateSecretRefRegistration, vaultLocatorHash,
  DEFAULT_ROTATION_POLICY,
  type RotationAssessment, type RotationTrigger, type SecretRefReasonCode, type SecretRefRow, type SecretRefStatus, type VaultAuditType, type VaultEnvironment, type VaultSignalKind, type VaultSignalSink
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { containsSecret } from "../services/secret-scan.ts";
import { newSecretRefId } from "./id.ts";
import { SECRET_REF_COLUMNS, parseSecretRefRow, reportInvalidSecretRef, toSecretRefRow, type SecretRefInvalidSink } from "./store.ts";

/**
 * WP-MC5b (K2/K6/K8): SKRIVESIDEN av registeret (`secret_refs` + `secret_ref_events`). Kjøres med ADMIN-pool (migrate-tjenesten/CLI): runtime-rollen har ingen skriverett (kun `last_used_at`), og databasevaktene gjelder uansett. Hver operasjon er EN transaksjon med
 * statusendringen, hendelsesraden (utsatt databasevakt krever den) og revisjonsraden (`vault.*`, via den ene revisjonsskriveren), og et signal ETTER commit. INGEN verdi, lokator eller leverandørtekst lagres eller revideres (lokator kun som kort hash).
 * All tekst som lagres (formål, connector, statisk ref, lokatornavn, aktør, korrelasjon) er kort, mønsterbegrenset og skannes av den ENE hemmelighetsskanneren (`containsSecret`) + en formsjekk (ubrutt bokstav-/siffer-rad på 32 tegn eller mer): en verdi-lignende tekst avvises
 * (`value_like`) uten å gjengis.
 */
export type SecretRefRegistryErrorCode =
  | "input_invalid" | "value_like" | "actor_invalid" | "correlation_invalid" | "reason_invalid" | "trigger_invalid" | "tenant_not_found" | "ref_not_found" | "transition_illegal"
  | "connector_unknown" | "connector_ref_mismatch" | "credential_ref_reserved" | "conflict" | "rotated_at_invalid";

export class SecretRefRegistryError extends Error {
  constructor(readonly code: SecretRefRegistryErrorCode, readonly problems: readonly string[] = []) {
    super(`secret_ref_registry:${code}${problems.length > 0 ? `:${problems.join(",")}` : ""}`);
    this.name = "SecretRefRegistryError";
  }
}

export interface SecretRefRegistryOptions {
  readonly signals?: VaultSignalSink;
  readonly now?: () => Date;
  /** Lukket liste over connector-id-er (connector-registeret) der det finnes; utelatt = kun mønsteret kontrolleres. */
  readonly knownConnectorIds?: ReadonlySet<string>;
  /**
   * Lukket liste over hvilke statiske refs (påkrevde og valgfrie) hver connector bruker. Når BÅDE `connector_id` og `credential_ref` oppgis og connectoren står her, MÅ refen være en av dens egne (`connector_ref_mismatch` ellers): en feilregistrering (en ref under feil connector)
   * gir ellers feil rotasjonsmåling og feil treff i `requireRotationFor`. Utelatt = ingen slik kontroll.
   */
  readonly connectorCredentialRefs?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Statiske refs som aldri kan overtas (interne markører uten leverandør-secret). */
  readonly reservedCredentialRefs?: ReadonlySet<string>;
  readonly newId?: () => string;
  /** Teller/logg for rader som ikke var fullt gyldige (en ugyldig tid er `null`; en rad som ikke lar seg tolke hoppes over i lister): kun faste koder og id-er. */
  readonly onInvalid?: SecretRefInvalidSink;
}

export type SecretRefChange = { readonly row: SecretRefRow; readonly changed: boolean };

/** Utfallet av en hendelsesutloser over flere refs: `skipped` = et ref som ikke lenger kunne endres (tilbakekalt/avviklet midt i lopa), `failed` = en uventet feil pa ett ref (lopa fortsetter: nodbremsen skal na ALLE refs). */
export interface RotationRequirementOutcome {
  readonly matched: number;
  readonly changed: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Dedupe-vinduet for kalenderforfall (23 t) og toleransen for en `assessed_at` foran nå (5 min): se `sweepOverdue`. */
export const SWEEP_DEDUPE_MS = 23 * 3_600_000;
export const SWEEP_FUTURE_SKEW_MS = 5 * 60_000;

/** En lang, ubrutt bokstav-/siffer-rad er aldri et navn eller en slug (rader i navn brytes av `_`, `-`, `.`). */
const LONG_RUN = /[A-Za-z0-9]{32,}/;
const valueLike = (text: string): boolean => containsSecret(text) || LONG_RUN.test(text);

const LIVE_STATUSES: readonly SecretRefStatus[] = ["active", "rotation_required", "rotating"];
const REVOKE_REASONS: readonly SecretRefReasonCode[] = ["owner_decision", ...ROTATION_TRIGGERS];
const RETIRE_REASONS: readonly SecretRefReasonCode[] = ["owner_decision", "superseded", "no_longer_needed"];

interface ChangeOp {
  readonly to: SecretRefStatus;
  readonly reason: SecretRefReasonCode;
  readonly actor: string;
  readonly correlation: string | undefined;
  readonly allowedFrom: readonly SecretRefStatus[];
  readonly rotatedAt?: Date;
  readonly auditType?: VaultAuditType;
  readonly signal?: VaultSignalKind;
  /** `true`: er refet allerede i til-status, er det en no-op (ingen ny hendelse), ikke en feil. */
  readonly noopIfAlready?: boolean;
}

/** `person:<id>` (eier-handling) eller `system:<kilde>` -> personen i revisjonsraden (`system` for systemaktører). */
function auditPersonOf(actor: string): string {
  return actor.startsWith("person:") ? actor.slice("person:".length) : "system";
}

export class SecretRefRegistry {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly pool: pg.Pool, private readonly options: SecretRefRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => newSecretRefId());
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- registrering

  /** Registrerer et nytt ref (`active`, aldri en verdi). Idempotens: et nytt kall gir et NYTT ref (id er tilfeldig), men samme lokator/statiske navn kolliderer (`conflict`) så lenge det første lever. */
  async register(input: unknown, actor: string, correlation?: string): Promise<SecretRefRow> {
    this.checkActor(actor, correlation);
    const validated = validateSecretRefRegistration(input, this.now());
    if (!validated.ok) throw new SecretRefRegistryError("input_invalid", validated.problems);
    const v = validated.value;
    const locator = parseVaultLocator(v.vault_locator);
    if (!locator.ok) throw new SecretRefRegistryError("input_invalid", ["locator_invalid"]);
    const texts = [v.purpose, v.connector_id ?? "", v.credential_ref ?? "", locator.parts.name];
    if (texts.some((t) => t !== "" && valueLike(t))) throw new SecretRefRegistryError("value_like");
    if (v.connector_id !== null && this.options.knownConnectorIds !== undefined && !this.options.knownConnectorIds.has(v.connector_id)) throw new SecretRefRegistryError("connector_unknown");
    if (v.credential_ref !== null && this.options.reservedCredentialRefs?.has(v.credential_ref) === true) throw new SecretRefRegistryError("credential_ref_reserved");
    if (v.connector_id !== null && v.credential_ref !== null) {
      const own = this.options.connectorCredentialRefs?.get(v.connector_id);
      if (own !== undefined && !own.has(v.credential_ref)) throw new SecretRefRegistryError("connector_ref_mismatch");
    }
    const id = this.newId();
    if (!isSecretRefId(id)) throw new SecretRefRegistryError("input_invalid", ["id_invalid"]);
    try {
      return await withTenantTransaction(this.pool, v.tenant_id, async (client) => {
        await client.query(
          `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [id, v.tenant_id, v.environment, v.purpose, v.connector_id, v.credential_ref, v.vault_locator, v.risk_class, v.rotation_max_age_days, v.allowed_job_classes, actor, v.last_rotated_at]
        );
        await this.insertEvent(client, v.tenant_id, id, "registered", null, "active", "registered", actor, correlation);
        await writeAudit(client, { tenant_id: v.tenant_id, person_id: auditPersonOf(actor) }, {
          type: "vault.ref_registered", decision: "ALLOW",
          payload: {
            secret_ref_id: id, environment: v.environment, risk_class: v.risk_class, purpose: v.purpose, ...(v.connector_id !== null ? { connector_id: v.connector_id } : {}), ...(v.credential_ref !== null ? { credential_ref: v.credential_ref } : {}),
            locator_hash: vaultLocatorHash(v.vault_locator), job_classes: v.allowed_job_classes, actor
          }
        });
        const res = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE secret_ref_id = $1`, [id]);
        return toSecretRefRow(res.rows[0] as Record<string, unknown>);
      });
    } catch (err) {
      throw this.mapDbError(err);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- statusoverganger (K6)

  /**
   * Hendelsesstyrt rotasjonskrav (HF3 §5.4: lekkasje, eierskifte, offboarding, tillatelsesendring, hendelse/mistanke, tenant-endring): `active|rotating -> rotation_required` med statusendring, hendelse, revisjon (`vault.rotation_required`) i SAMME transaksjon, og et
   * signal etter commit. Allerede `rotation_required` er en no-op (ingen ny hendelse). Et tilbakekalt/avviklet ref kan ikke kreve rotasjon (`transition_illegal`).
   */
  async markRotationRequired(tenantId: string, secretRefId: string, trigger: RotationTrigger, actor: string, correlation?: string): Promise<SecretRefChange> {
    if (!isRotationTrigger(trigger)) throw new SecretRefRegistryError("trigger_invalid");
    return this.change(tenantId, secretRefId, { to: "rotation_required", reason: trigger, actor, correlation, allowedFrom: ["active", "rotating"], auditType: "vault.rotation_required", signal: "rotation_required", noopIfAlready: true });
  }

  /**
   * Samme utløser for alle levende refs som treffer filteret (tenant-endring og offboarding gjelder ofte hele tenanten, en lekkasje en connector). Hvert ref har sin egen transaksjon. Dette er nødbremsen etter en lekkasje: ETT ref som endres samtidig (tilbakekalt midt i løpa) eller
   * feiler avbryter aldri resten (`skipped` / `failed` telles), så ingen ref blir stående `active` fordi en annen stoppet løkka (B-L5).
   */
  async requireRotationFor(
    filter: { tenant_id: string; trigger: RotationTrigger; connector_id?: string; credential_ref?: string; environment?: VaultEnvironment }, actor: string, correlation?: string
  ): Promise<RotationRequirementOutcome> {
    if (!isRotationTrigger(filter.trigger)) throw new SecretRefRegistryError("trigger_invalid");
    const rows = (await this.list(filter.tenant_id, { statuses: ["active", "rotating"] })).filter(
      (r) => (filter.connector_id === undefined || r.connector_id === filter.connector_id) && (filter.credential_ref === undefined || r.credential_ref === filter.credential_ref) && (filter.environment === undefined || r.environment === filter.environment)
    );
    let changed = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const res = await this.markRotationRequired(filter.tenant_id, row.secret_ref_id, filter.trigger, actor, correlation);
        if (res.changed) changed += 1;
      } catch (err) {
        if (err instanceof SecretRefRegistryError && (err.code === "transition_illegal" || err.code === "ref_not_found")) skipped += 1;
        else failed += 1;
      }
    }
    return { matched: rows.length, changed, skipped, failed };
  }

  /** Rotasjonen er startet (`active|rotation_required -> rotating`): refet løses ikke mens verdien byttes. UTFØRELSEN mot leverandøren er DEFERRED (ingen verifisert endepunkt): eieren bytter verdien i hvelvet. */
  async startRotation(tenantId: string, secretRefId: string, actor: string, correlation?: string): Promise<SecretRefChange> {
    return this.change(tenantId, secretRefId, { to: "rotating", reason: "rotation_started", actor, correlation, allowedFrom: ["active", "rotation_required"], noopIfAlready: true });
  }

  /** Rotasjonen er ferdig (`rotating|rotation_required -> active`) med en NY baseline (`rotatedAt`, framover og ikke i fremtiden: databasevakten). Refet løses igjen. */
  async completeRotation(tenantId: string, secretRefId: string, rotatedAt: Date, actor: string, correlation?: string): Promise<SecretRefChange> {
    if (!(rotatedAt instanceof Date) || !Number.isFinite(rotatedAt.getTime()) || rotatedAt.getTime() - this.now().getTime() > DEFAULT_ROTATION_POLICY.future_skew_ms) throw new SecretRefRegistryError("rotated_at_invalid");
    return this.change(tenantId, secretRefId, { to: "active", reason: "rotation_done", actor, correlation, allowedFrom: ["rotating", "rotation_required"], rotatedAt });
  }

  /** Rotasjonen mislyktes (`rotating -> rotation_required`): kravet står, refet løses ikke. */
  async failRotation(tenantId: string, secretRefId: string, actor: string, correlation?: string): Promise<SecretRefChange> {
    return this.change(tenantId, secretRefId, { to: "rotation_required", reason: "rotation_failed", actor, correlation, allowedFrom: ["rotating"], auditType: "vault.rotation_required", signal: "rotation_required" });
  }

  /** Tilbakekalling (`-> revoked`, endestasjon for bruk): refet løses aldri igjen og navnet faller IKKE tilbake til legacy. `reason` er en av de lukkede kodene (`owner_decision` eller en utløser). */
  async revoke(tenantId: string, secretRefId: string, reason: SecretRefReasonCode, actor: string, correlation?: string): Promise<SecretRefChange> {
    if (!REVOKE_REASONS.includes(reason)) throw new SecretRefRegistryError("reason_invalid");
    return this.change(tenantId, secretRefId, { to: "revoked", reason, actor, correlation, allowedFrom: LIVE_STATUSES, auditType: "vault.ref_revoked", noopIfAlready: true });
  }

  /** Avvikling (`-> retired`): registreringen er slutt og navnet/lokatoren frigis (en statisk ref går tilbake til legacy-stien). Sletter aldri en verdi. */
  async retire(tenantId: string, secretRefId: string, reason: SecretRefReasonCode, actor: string, correlation?: string): Promise<SecretRefChange> {
    if (!RETIRE_REASONS.includes(reason)) throw new SecretRefRegistryError("reason_invalid");
    return this.change(tenantId, secretRefId, { to: "retired", reason, actor, correlation, allowedFrom: [...LIVE_STATUSES, "revoked"], auditType: "vault.ref_retired", noopIfAlready: true });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- lesing

  async get(tenantId: string, secretRefId: string): Promise<SecretRefRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 AND secret_ref_id = $2`, [tenantId, secretRefId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? null : parseSecretRefRow(row, this.options.onInvalid);
    });
  }

  /**
   * Tenantens refs. EN rad som ikke lar seg tolke hoppes over og meldes (`onInvalid`), den velter aldri hele listen: `assessments`, `sweepOverdue` og nødbremsen `requireRotationFor` bygger på denne, og et register som svikter for hele tenanten
   * på grunn av én rad svikter når det trengs mest (A-M1). En ugyldig tid er `null` (ukjent) og raden er med.
   */
  async list(tenantId: string, filter: { statuses?: readonly SecretRefStatus[]; environment?: VaultEnvironment } = {}): Promise<SecretRefRow[]> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 ORDER BY created_at, secret_ref_id`, [tenantId]);
      const rows: SecretRefRow[] = [];
      for (const raw of res.rows as Record<string, unknown>[]) {
        try {
          rows.push(parseSecretRefRow(raw, this.options.onInvalid));
        } catch {
          const id = raw["secret_ref_id"];
          reportInvalidSecretRef(this.options.onInvalid, { secret_ref_id: typeof id === "string" && isSecretRefId(id) ? id : null, kind: "row_invalid", columns: [] });
        }
      }
      return rows.filter((r) => (filter.statuses === undefined || filter.statuses.includes(r.status)) && (filter.environment === undefined || r.environment === filter.environment));
    });
  }

  async events(tenantId: string, secretRefId: string): Promise<Array<{ event_type: string; from_status: string | null; to_status: string; reason_code: string; actor: string; correlation: string | null; occurred_at: string }>> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(
        "SELECT event_type, from_status, to_status, reason_code, actor, correlation, occurred_at FROM secret_ref_events WHERE tenant_id = $1 AND secret_ref_id = $2 ORDER BY occurred_at, event_id", [tenantId, secretRefId]
      );
      return (res.rows as Array<Record<string, unknown>>).map((r) => ({
        event_type: String(r["event_type"]), from_status: r["from_status"] === null ? null : String(r["from_status"]), to_status: String(r["to_status"]), reason_code: String(r["reason_code"]), actor: String(r["actor"]),
        correlation: r["correlation"] === null ? null : String(r["correlation"]), occurred_at: new Date(r["occurred_at"] as string).toISOString()
      }));
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- rotasjonsvurdering (mater EV-17)

  /** Rotasjonsstatus for hvert LEVENDE ref (ren funksjon over radens klasse, frist og siste rotasjon). Måler bare - endrer ingenting. */
  async assessments(tenantId: string, now: Date = this.now()): Promise<Array<{ ref: SecretRefRow; rotation: RotationAssessment }>> {
    const rows = await this.list(tenantId, { statuses: LIVE_STATUSES });
    return rows.map((ref) => ({ ref, rotation: rotationStatus({ risk_class: ref.risk_class, last_rotated_at: ref.last_rotated_at, now, row_max_age_days: ref.rotation_max_age_days }) }));
  }

  /**
   * Kalenderforfall: for hvert levende ref som er `overdue` eller `stale` skrives `vault.rotation_overdue` (revisjon) og signalet `rotation_overdue`, høyst én gang per 23 timer per ref (terskelen er 23 og ikke 24 t, så et daglig sveip med litt klokkejitter melder hver dag og
   * ikke annenhver; B-L6). Dedupe leser kun GYLDIGE, ikke-framtidige `assessed_at` (fast ISO-form, høyst 5 minutter foran nå): en forhåndsbesatt rad med en fjern dato slår aldri av meldingen (A-L7). Endrer ALDRI status (kalenderen er en måling, ikke en sperre: eieren er
   * suveren, D-41; en hendelse eller eieren selv setter `rotation_required`). `special` har ingen kalender og meldes aldri.
   */
  async sweepOverdue(tenantId: string, now: Date = this.now()): Promise<{ assessed: number; reported: number; already_reported: number }> {
    const all = await this.assessments(tenantId, now);
    let reported = 0;
    let already = 0;
    for (const { ref, rotation } of all) {
      if (rotation.status !== "overdue" && rotation.status !== "stale") continue;
      const fresh = await withTenantTransaction(this.pool, tenantId, async (client) => {
        // Dedupe pa vurderingsklokken (`assessed_at` i nyttelasten, ISO UTC med fast bredde: tekstsammenligning er tidssammenligning), ikke pa radens databasetid: samme klokke for vurdering og dedupe. Kun den faste ISO-formen og kun tider som ikke ligger mer enn 5 minutter foran nå teller.
        const seen = await client.query(
          `SELECT 1 FROM audit_events
            WHERE tenant_id = $1 AND type = 'vault.rotation_overdue' AND payload->>'secret_ref_id' = $2
              AND payload->>'assessed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$' AND payload->>'assessed_at' > $3 AND payload->>'assessed_at' <= $4 LIMIT 1`,
          [tenantId, ref.secret_ref_id, new Date(now.getTime() - SWEEP_DEDUPE_MS).toISOString(), new Date(now.getTime() + SWEEP_FUTURE_SKEW_MS).toISOString()]
        );
        if ((seen.rowCount ?? 0) > 0) return false;
        await writeAudit(client, { tenant_id: tenantId, person_id: "system" }, {
          type: "vault.rotation_overdue", decision: "ALLOW",
          payload: {
            secret_ref_id: ref.secret_ref_id, environment: ref.environment, risk_class: ref.risk_class, rotation_status: rotation.status, max_age_days: rotation.max_age_days,
            age_days: rotation.age_ms === null ? null : Math.floor(rotation.age_ms / 86_400_000), assessed_at: now.toISOString()
          }
        });
        return true;
      });
      if (!fresh) {
        already += 1;
        continue;
      }
      reported += 1;
      await this.emit("rotation_overdue", tenantId, ref, rotation.status);
    }
    return { assessed: all.length, reported, already_reported: already };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- internt

  private checkActor(actor: string, correlation: string | undefined): void {
    if (typeof actor !== "string" || !SECRET_REF_ACTOR_RE.test(actor) || valueLike(actor)) throw new SecretRefRegistryError("actor_invalid");
    if (correlation !== undefined && (typeof correlation !== "string" || !SECRET_REF_CORRELATION_RE.test(correlation) || valueLike(correlation))) throw new SecretRefRegistryError("correlation_invalid");
  }

  private async insertEvent(
    client: pg.PoolClient, tenantId: string, secretRefId: string, type: string, from: SecretRefStatus | null, to: SecretRefStatus, reason: SecretRefReasonCode, actor: string, correlation: string | undefined
  ): Promise<void> {
    await client.query(
      `INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [`ev-${randomUUID()}`, tenantId, secretRefId, type, from, to, reason, actor, correlation ?? null]
    );
  }

  private async change(tenantId: string, secretRefId: string, op: ChangeOp): Promise<SecretRefChange> {
    this.checkActor(op.actor, op.correlation);
    if (!SECRET_REF_REASON_CODES.includes(op.reason)) throw new SecretRefRegistryError("reason_invalid");
    if (!isSecretRefId(secretRefId)) throw new SecretRefRegistryError("ref_not_found");
    let result: SecretRefChange;
    try {
      result = await withTenantTransaction(this.pool, tenantId, async (client) => {
        const cur = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 AND secret_ref_id = $2 FOR UPDATE`, [tenantId, secretRefId]);
        const found = cur.rows[0] as Record<string, unknown> | undefined;
        if (found === undefined) throw new SecretRefRegistryError("ref_not_found");
        const row = parseSecretRefRow(found, this.options.onInvalid);
        if (row.status === op.to && op.noopIfAlready === true) return { row, changed: false };
        const type = secretRefEventTypeFor(row.status, op.to);
        if (type === null || !op.allowedFrom.includes(row.status)) throw new SecretRefRegistryError("transition_illegal", [`${row.status}>${op.to}`]);
        if (op.rotatedAt !== undefined) await client.query("UPDATE secret_refs SET status = $1, last_rotated_at = $2 WHERE tenant_id = $3 AND secret_ref_id = $4", [op.to, op.rotatedAt.toISOString(), tenantId, secretRefId]);
        else await client.query("UPDATE secret_refs SET status = $1 WHERE tenant_id = $2 AND secret_ref_id = $3", [op.to, tenantId, secretRefId]);
        await this.insertEvent(client, tenantId, secretRefId, type, row.status, op.to, op.reason, op.actor, op.correlation);
        if (op.auditType !== undefined) {
          await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(op.actor) }, {
            type: op.auditType, decision: "ALLOW", reason: op.reason,
            payload: { secret_ref_id: secretRefId, environment: row.environment, risk_class: row.risk_class, from_status: row.status, to_status: op.to, actor: op.actor }
          });
        }
        const after = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 AND secret_ref_id = $2`, [tenantId, secretRefId]);
        return { row: toSecretRefRow(after.rows[0] as Record<string, unknown>), changed: true };
      });
    } catch (err) {
      throw err instanceof SecretRefRegistryError ? err : this.mapDbError(err);
    }
    if (result.changed && op.signal !== undefined) await this.emit(op.signal, tenantId, result.row, op.reason);
    return result;
  }

  /** Signaler leveres ETTER commit og kan aldri endre noe: en feil i mottakeren telles og ignoreres. */
  private async emit(kind: VaultSignalKind, tenantId: string, ref: SecretRefRow, code: string): Promise<void> {
    if (this.options.signals === undefined) return;
    try {
      await this.options.signals.emit({ kind, tenant_id: tenantId, at_ms: this.now().getTime(), code: code.replace(/[^a-z0-9_]/g, "_").slice(0, 64), secret_ref_id: ref.secret_ref_id, environment: ref.environment });
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }

  private mapDbError(err: unknown): SecretRefRegistryError {
    const e = err as { code?: unknown; message?: unknown };
    const message = typeof e.message === "string" ? e.message : "";
    if (e.code === "23505") return new SecretRefRegistryError("conflict");
    if (e.code === "23503") return new SecretRefRegistryError("tenant_not_found");
    if (e.code === "23514" && /rotation_(goes_backwards|in_future|without_new_baseline|invalid)/.test(message)) return new SecretRefRegistryError("rotated_at_invalid");
    if (e.code === "23514" && /transition_illegal/.test(message)) return new SecretRefRegistryError("transition_illegal");
    if (e.code === "23514") return new SecretRefRegistryError("input_invalid", ["db_check"]);
    // Alt annet (tilkobling, tidsavbrudd, rettigheter) bobler opp uendret: aldri en stille «ok».
    throw err;
  }
}
