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

/**
 * Tolerant lesing av en NULLBAR tidskolonne (`last_rotated_at`, `last_used_at`): en tid som ikke lar seg tolke (`infinity`, `-infinity`, et ar utenfor det klientene kan tolke) er `null` (= ukjent) og meldes i `diagnostics`, aldri et kast. Databasevaktene (migrasjon 174)
 * lar ingen forgifte kolonnene, men et register som velter for HELE tenanten pa en eneste rad er en nodbrems som svikter nar den trengs (A-M1): den ugyldige tiden er ukjent (`stale` i rotasjonsmalingen), raden kan fortsatt tilbakekalles og repareres.
 */
const tolerantIsoOrNull = (value: unknown, column: "last_rotated_at" | "last_used_at", diagnostics: SecretRefRowDiagnostics | undefined): string | null => {
  try {
    return isoOrNull(value);
  } catch {
    diagnostics?.invalid_times.push(column);
    return null;
  }
};

/** Hva som var galt med en rad som likevel ble tolket (kun kolonnenavn fra en lukket liste, aldri en verdi). */
export interface SecretRefRowDiagnostics {
  readonly invalid_times: Array<"last_rotated_at" | "last_used_at">;
}

/** Validerer og normaliserer en rad fra databasen. Kaster `secret_ref_row_invalid` ved enhver ukjent verdi; en ugyldig NULLBAR tid (`last_rotated_at`, `last_used_at`) er `null` og meldes i `diagnostics`. */
export function toSecretRefRow(raw: Record<string, unknown>, diagnostics?: SecretRefRowDiagnostics): SecretRefRow {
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
    last_rotated_at: tolerantIsoOrNull(raw["last_rotated_at"], "last_rotated_at", diagnostics),
    last_used_at: tolerantIsoOrNull(raw["last_used_at"], "last_used_at", diagnostics),
    status_changed_at: changedAt
  };
}

/** Meldingen om en rad som ikke var fullt gyldig (kun id, art og kolonnenavn fra en lukket liste; aldri en verdi). */
export interface SecretRefInvalidReport {
  readonly secret_ref_id: string | null;
  readonly kind: "time_invalid" | "row_invalid";
  readonly columns: readonly string[];
}
export type SecretRefInvalidSink = (report: SecretRefInvalidReport) => void;

/** Meld en ugyldig rad uten at mottakeren kan endre noe (en feil i mottakeren svelges). */
export function reportInvalidSecretRef(sink: SecretRefInvalidSink | undefined, report: SecretRefInvalidReport): void {
  if (sink === undefined) return;
  try {
    sink(report);
  } catch {
    // en teller/logg kan aldri velte en lesing
  }
}

/** `toSecretRefRow` med melding til mottakeren nar en nullbar tid var ugyldig (og ble `null`). */
export function parseSecretRefRow(raw: Record<string, unknown>, sink?: SecretRefInvalidSink): SecretRefRow {
  const diagnostics: SecretRefRowDiagnostics = { invalid_times: [] };
  const row = toSecretRefRow(raw, diagnostics);
  if (diagnostics.invalid_times.length > 0) reportInvalidSecretRef(sink, { secret_ref_id: row.secret_ref_id, kind: "time_invalid", columns: [...diagnostics.invalid_times] });
  return row;
}

export interface PgSecretRefReaderOptions {
  /** Teller/logg for rader med en ugyldig tid (behandlet som ukjent); kun faste koder og id-er. */
  readonly onInvalid?: SecretRefInvalidSink;
}

export class PgSecretRefReader implements SecretRefReader {
  constructor(private readonly pool: pg.Pool, private readonly options: PgSecretRefReaderOptions = {}) {}

  async findById(tenantId: string, secretRefId: string): Promise<SecretRefRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE secret_ref_id = $1`, [secretRefId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? null : parseSecretRefRow(row, this.options.onInvalid);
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
      return row === undefined ? null : parseSecretRefRow(row, this.options.onInvalid);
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
