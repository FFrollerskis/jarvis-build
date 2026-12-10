import type pg from "pg";
import {
  SECRET_REF_ID_RE, SECRET_REF_STATUSES, VAULT_CREDENTIAL_REF_RE, VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, VAULT_RISK_CLASSES,
  type SecretRefRow, type SecretRefStatus, type VaultEnvironment, type VaultJobClass, type VaultRiskClass
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import type { SecretRefReader, VaultAuditEntry, VaultAuditSink, VaultAuditSubject } from "./types.ts";

/**
 * WP-MC5b (K2/K3): Postgres-lesing av registeret (runtime-rollen; tenant-kontekst; RLS FORCE) og revisjonsmottakeren. Radene VALIDERES mot de lukkede listene ved lesing: en rad med en ukjent verdi (en rad rørt utenom tjenesten) er en FEIL
 * (`secret_ref_row_invalid`), aldri en stille tolkning - resolveren avviser da fail closed. Ingen kolonne bærer en verdi.
 */
export const SECRET_REF_COLUMNS =
  "secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, status, allowed_job_classes, created_at, last_rotated_at, last_used_at, status_changed_at";

const isoOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error("secret_ref_row_invalid");
  return new Date(ms).toISOString();
};

/** Validerer og normaliserer en rad fra databasen. Kaster `secret_ref_row_invalid` ved enhver ukjent verdi. */
export function toSecretRefRow(raw: Record<string, unknown>): SecretRefRow {
  const str = (v: unknown): string => {
    if (typeof v !== "string") throw new Error("secret_ref_row_invalid");
    return v;
  };
  const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : str(v));
  const id = str(raw["secret_ref_id"]);
  const environment = str(raw["environment"]);
  const risk = str(raw["risk_class"]);
  const status = str(raw["status"]);
  const classes = raw["allowed_job_classes"];
  const credentialRef = strOrNull(raw["credential_ref"]);
  const maxAge = raw["rotation_max_age_days"];
  if (!SECRET_REF_ID_RE.test(id)) throw new Error("secret_ref_row_invalid");
  if (!(VAULT_ENVIRONMENTS as readonly string[]).includes(environment)) throw new Error("secret_ref_row_invalid");
  if (!(VAULT_RISK_CLASSES as readonly string[]).includes(risk)) throw new Error("secret_ref_row_invalid");
  if (!(SECRET_REF_STATUSES as readonly string[]).includes(status)) throw new Error("secret_ref_row_invalid");
  if (!Array.isArray(classes) || classes.length === 0 || !classes.every((c) => typeof c === "string" && (VAULT_JOB_CLASSES as readonly string[]).includes(c))) throw new Error("secret_ref_row_invalid");
  if (credentialRef !== null && !VAULT_CREDENTIAL_REF_RE.test(credentialRef)) throw new Error("secret_ref_row_invalid");
  if (maxAge !== null && maxAge !== undefined && (typeof maxAge !== "number" || !Number.isInteger(maxAge) || maxAge < 1)) throw new Error("secret_ref_row_invalid");
  const createdAt = isoOrNull(raw["created_at"]);
  const changedAt = isoOrNull(raw["status_changed_at"]);
  if (createdAt === null || changedAt === null) throw new Error("secret_ref_row_invalid");
  return {
    secret_ref_id: id,
    tenant_id: str(raw["tenant_id"]),
    environment: environment as VaultEnvironment,
    purpose: str(raw["purpose"]),
    connector_id: strOrNull(raw["connector_id"]),
    credential_ref: credentialRef,
    vault_locator: str(raw["vault_locator"]),
    risk_class: risk as VaultRiskClass,
    rotation_max_age_days: typeof maxAge === "number" ? maxAge : null,
    status: status as SecretRefStatus,
    allowed_job_classes: [...(classes as string[])] as VaultJobClass[],
    created_at: createdAt,
    last_rotated_at: isoOrNull(raw["last_rotated_at"]),
    last_used_at: isoOrNull(raw["last_used_at"]),
    status_changed_at: changedAt
  };
}

export class PgSecretRefReader implements SecretRefReader {
  constructor(private readonly pool: pg.Pool) {}

  async findById(tenantId: string, secretRefId: string): Promise<SecretRefRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE secret_ref_id = $1`, [secretRefId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? null : toSecretRefRow(row);
    });
  }

  async findByCredentialRef(tenantId: string, environment: VaultEnvironment, credentialRef: string): Promise<SecretRefRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      // Kun levende rader styrer navnet (`retired` frigir det). Den delvise unike indeksen gjør at det finnes høyst én slik rad.
      const res = await client.query(
        `SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 AND environment = $2 AND credential_ref = $3 AND status <> 'retired'`,
        [tenantId, environment, credentialRef]
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? null : toSecretRefRow(row);
    });
  }

  async touchUse(tenantId: string, secretRefId: string, minIntervalMs: number): Promise<boolean> {
    const interval = Number.isFinite(minIntervalMs) && minIntervalMs >= 0 ? Math.floor(minIntervalMs) : 3_600_000;
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      // Kolonne-grant: runtime kan KUN skrive `last_used_at`. Databasevakten krever framover-gående tid og at refet er levende.
      const res = await client.query(
        `UPDATE secret_refs SET last_used_at = clock_timestamp()
          WHERE tenant_id = $1 AND secret_ref_id = $2 AND status = 'active' AND (last_used_at IS NULL OR last_used_at <= clock_timestamp() - ($3::float8 * interval '1 millisecond'))`,
        [tenantId, secretRefId, interval]
      );
      return res.rowCount === 1;
    });
  }
}

/** Revisjon via den ENE skriveren (`writeAudit`: skanner nyttelasten og reason sentralt). Hver oppføring skrives i en egen kort tenant-transaksjon. */
export class PgVaultAuditSink implements VaultAuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async record(subject: VaultAuditSubject, entry: VaultAuditEntry): Promise<void> {
    await withTenantTransaction(this.pool, subject.tenant_id, (client) =>
      writeAudit(client, subject, {
        type: entry.type,
        ...(entry.decision !== undefined ? { decision: entry.decision } : {}),
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        payload: entry.payload,
        ...(entry.task_id !== undefined ? { task_id: entry.task_id } : {}),
        ...(entry.trace_id !== undefined ? { trace_id: entry.trace_id } : {})
      })
    );
  }
}
