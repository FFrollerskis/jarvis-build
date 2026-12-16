import type pg from "pg";
import {
  CONNECTION_CONNECTOR_ID_RE, CONNECTION_ID_RE, CONNECTION_MODES, CONNECTION_STATUSES, CONNECTION_VERIFICATION_STATUSES, DataSensitivitySchema, PROVIDER_GATED_FUNCTIONS, PROVIDER_SLUG_RE, PROVIDER_VERIFICATION_ID_RE, PROVIDER_VERIFICATION_KINDS,
  PROVIDER_VERIFICATION_STATUSES, SECRET_REF_ID_RE, VAULT_ENVIRONMENTS, isProviderGatedFunction, type ConnectionCandidate, type ConnectionEnvironment, type ConnectionMode, type ConnectionRow, type ConnectionStatus,
  type ConnectionVerificationStatus, type DelegatedFacts, type ProviderGatedFunction, type ProviderVerificationKind, type ProviderVerificationRow, type ProviderVerificationStatus
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import type { ConnectionAuditEntry, ConnectionAuditSink, ConnectionAuditSubject, ConnectionCandidates, ConnectionReader } from "./types.ts";

/**
 * WP-MC6a (K2/K4): Postgres-lesing av registeret (runtime-rollen; tenant-kontekst; RLS FORCE) og revisjonsmottakeren. Radene VALIDERES mot de lukkede listene ved lesing: en rad med en ukjent verdi (en rad rørt utenom tjenesten) er en FEIL
 * (`connection_row_invalid`), aldri en stille tolkning. En NULLBAR tid (`verified_at`, `verification_expires_at`) som ikke lar seg tolke leses TOLERANT: `verified_at` blir `null` (ukjent) og en forgiftet frist blir 1970-01-01 (utløpt: fail closed),
 * begge meldt til `onInvalid`. Én ugyldig rad velter aldri en tenants liste: den hoppes over og meldes (lister) eller er utilgjengelig (gatewayen).
 */
export const CONNECTION_COLUMNS =
  "connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, scopes, status, data_class, delegated_person_id, verification_status, verified_at, verification_expires_at, created_by, created_at, status_changed_at";

export const connectionColumns = (alias: string): string => CONNECTION_COLUMNS.split(", ").map((c) => `${alias}.${c}`).join(", ");

const isoOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error("connection_row_invalid");
  return new Date(ms).toISOString();
};

/** Utløpt-for-lengst: en forgiftet frist (utenfor det klientene kan tolke) leses som dette og regnes dermed som utløpt (fail closed), aldri som «ingen frist». */
export const POISONED_EXPIRY_ISO = "1970-01-01T00:00:00.000Z";

export interface ConnectionRowDiagnostics {
  readonly invalid_times: Array<"verified_at" | "verification_expires_at">;
}

/** Validerer og normaliserer en rad fra databasen. Kaster `connection_row_invalid` ved enhver ukjent verdi; en ugyldig NULLBAR tid er tolerert og meldt i `diagnostics`. */
export function toConnectionRow(raw: Record<string, unknown>, diagnostics?: ConnectionRowDiagnostics): ConnectionRow {
  const str = (v: unknown): string => {
    if (typeof v !== "string") throw new Error("connection_row_invalid");
    return v;
  };
  const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : str(v));
  const id = str(raw["connection_id"]);
  const environment = str(raw["environment"]);
  const mode = str(raw["mode"]);
  const status = str(raw["status"]);
  const verification = str(raw["verification_status"]);
  const dataClass = str(raw["data_class"]);
  const connector = str(raw["connector_id"]);
  const secretRef = strOrNull(raw["secret_ref_id"]);
  const person = strOrNull(raw["delegated_person_id"]);
  const scopes = raw["scopes"];
  if (!CONNECTION_ID_RE.test(id)) throw new Error("connection_row_invalid");
  if (!(VAULT_ENVIRONMENTS as readonly string[]).includes(environment)) throw new Error("connection_row_invalid");
  if (!(CONNECTION_MODES as readonly string[]).includes(mode)) throw new Error("connection_row_invalid");
  if (!(CONNECTION_STATUSES as readonly string[]).includes(status)) throw new Error("connection_row_invalid");
  if (!(CONNECTION_VERIFICATION_STATUSES as readonly string[]).includes(verification)) throw new Error("connection_row_invalid");
  if (!DataSensitivitySchema.safeParse(dataClass).success) throw new Error("connection_row_invalid");
  if (!CONNECTION_CONNECTOR_ID_RE.test(connector)) throw new Error("connection_row_invalid");
  if (secretRef !== null && !SECRET_REF_ID_RE.test(secretRef)) throw new Error("connection_row_invalid");
  if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string")) throw new Error("connection_row_invalid");
  if ((mode === "delegated_user") !== (person !== null)) throw new Error("connection_row_invalid");
  const createdAt = isoOrNull(raw["created_at"]);
  const changedAt = isoOrNull(raw["status_changed_at"]);
  if (createdAt === null || changedAt === null) throw new Error("connection_row_invalid");
  let verifiedAt: string | null = null;
  try {
    verifiedAt = isoOrNull(raw["verified_at"]);
  } catch {
    diagnostics?.invalid_times.push("verified_at");
  }
  let expiresAt: string | null = null;
  try {
    expiresAt = isoOrNull(raw["verification_expires_at"]);
  } catch {
    diagnostics?.invalid_times.push("verification_expires_at");
    expiresAt = POISONED_EXPIRY_ISO;
  }
  return {
    connection_id: id,
    tenant_id: str(raw["tenant_id"]),
    environment: environment as ConnectionEnvironment,
    mode: mode as ConnectionMode,
    connector_id: connector,
    account_label: str(raw["account_label"]),
    secret_ref_id: secretRef,
    scopes: [...(scopes as string[])],
    status: status as ConnectionStatus,
    data_class: dataClass as ConnectionRow["data_class"],
    delegated_person_id: person,
    verification_status: verification as ConnectionVerificationStatus,
    verified_at: verifiedAt,
    verification_expires_at: expiresAt,
    created_by: str(raw["created_by"]),
    created_at: createdAt,
    status_changed_at: changedAt
  };
}

/** Meldingen om en rad som ikke var fullt gyldig (kun id, art og kolonnenavn fra en lukket liste; aldri en verdi). */
export interface ConnectionInvalidReport {
  readonly connection_id: string | null;
  readonly kind: "time_invalid" | "row_invalid";
  readonly columns: readonly string[];
}
export type ConnectionInvalidSink = (report: ConnectionInvalidReport) => void;

/** Meld en ugyldig rad uten at mottakeren kan endre noe (en feil i mottakeren svelges). */
export function reportInvalidConnection(sink: ConnectionInvalidSink | undefined, report: ConnectionInvalidReport): void {
  if (sink === undefined) return;
  try {
    sink(report);
  } catch {
    // en teller/logg kan aldri velte en lesing
  }
}

/** `toConnectionRow` med melding til mottakeren når en nullbar tid var ugyldig. */
export function parseConnectionRow(raw: Record<string, unknown>, sink?: ConnectionInvalidSink): ConnectionRow {
  const diagnostics: ConnectionRowDiagnostics = { invalid_times: [] };
  const row = toConnectionRow(raw, diagnostics);
  if (diagnostics.invalid_times.length > 0) reportInvalidConnection(sink, { connection_id: row.connection_id, kind: "time_invalid", columns: [...diagnostics.invalid_times] });
  return row;
}

/** Id-en for en rad som ikke lot seg tolke (kun når den selv er en gyldig id). */
export function connectionIdOfRaw(raw: Record<string, unknown>): string | null {
  const id = raw["connection_id"];
  return typeof id === "string" && CONNECTION_ID_RE.test(id) ? id : null;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ provider-verifisering

export const PROVIDER_VERIFICATION_COLUMNS = "verification_id, tenant_id, provider, kind, status, evidence_ref, blocks, verified_at, expires_at, created_by, created_at, status_changed_at";

/**
 * Validerer en `provider_verifications`-rad. En frist (`expires_at`) som ikke lar seg tolke leses som 1970-01-01 (utløpt: fail closed); et godkjenningstidspunkt som ikke lar seg tolke er `null`. Alt annet ukjent kaster `provider_verification_row_invalid`.
 */
export function toProviderVerificationRow(raw: Record<string, unknown>): ProviderVerificationRow {
  const str = (v: unknown): string => {
    if (typeof v !== "string") throw new Error("provider_verification_row_invalid");
    return v;
  };
  const id = str(raw["verification_id"]);
  const provider = str(raw["provider"]);
  const kind = str(raw["kind"]);
  const status = str(raw["status"]);
  const blocks = raw["blocks"];
  if (!PROVIDER_VERIFICATION_ID_RE.test(id)) throw new Error("provider_verification_row_invalid");
  if (!PROVIDER_SLUG_RE.test(provider)) throw new Error("provider_verification_row_invalid");
  if (!(PROVIDER_VERIFICATION_KINDS as readonly string[]).includes(kind)) throw new Error("provider_verification_row_invalid");
  if (!(PROVIDER_VERIFICATION_STATUSES as readonly string[]).includes(status)) throw new Error("provider_verification_row_invalid");
  if (!Array.isArray(blocks) || blocks.length === 0 || !blocks.every((b) => isProviderGatedFunction(b))) throw new Error("provider_verification_row_invalid");
  const evidence = raw["evidence_ref"];
  if (evidence !== null && evidence !== undefined && typeof evidence !== "string") throw new Error("provider_verification_row_invalid");
  let createdAt: string | null;
  let changedAt: string | null;
  try {
    createdAt = isoOrNull(raw["created_at"]);
    changedAt = isoOrNull(raw["status_changed_at"]);
  } catch {
    // `isoOrNull` kaster registerets kode: en provider-rad skal alltid gi sin EGEN kode (aldri `connection_row_invalid`)
    throw new Error("provider_verification_row_invalid");
  }
  if (createdAt === null || changedAt === null) throw new Error("provider_verification_row_invalid");
  let verifiedAt: string | null = null;
  try {
    verifiedAt = isoOrNull(raw["verified_at"]);
  } catch {
    verifiedAt = null;
  }
  let expiresAt: string | null = null;
  try {
    expiresAt = isoOrNull(raw["expires_at"]);
  } catch {
    expiresAt = POISONED_EXPIRY_ISO;
  }
  return {
    verification_id: id,
    tenant_id: str(raw["tenant_id"]),
    provider,
    kind: kind as ProviderVerificationKind,
    status: status as ProviderVerificationStatus,
    evidence_ref: typeof evidence === "string" ? evidence : null,
    blocks: [...(blocks as string[])] as ProviderGatedFunction[],
    verified_at: verifiedAt,
    expires_at: expiresAt,
    created_by: str(raw["created_by"]),
    created_at: createdAt,
    status_changed_at: changedAt
  };
}

const UNREADABLE_PROVIDER_VERIFICATION_ID = `pver_${"a".repeat(26)}`;

/**
 * En SYNTETISK, sperrende rad for en verifiseringsrad som ikke lot seg tolke. Uten den ville en rad som er rørt utenom tjenesten bare forsvinne fra evaluatoren, og en ANNEN godkjent rad for samme provider kunne slippe funksjonen gjennom (fail OPEN). Med den ser evaluatoren
 * alltid en sperre for provideren (`failed`, begge funksjoner), til raden er reparert. Raden er aldri lagret og bærer ingen verdi.
 */
export function unreadableProviderVerification(tenantId: string, provider: string): ProviderVerificationRow {
  return {
    verification_id: UNREADABLE_PROVIDER_VERIFICATION_ID, tenant_id: tenantId, provider, kind: "legal", status: "failed", evidence_ref: null, blocks: [...PROVIDER_GATED_FUNCTIONS], verified_at: null, expires_at: null,
    created_by: "system:unreadable", created_at: POISONED_EXPIRY_ISO, status_changed_at: POISONED_EXPIRY_ISO
  };
}

/**
 * Tolker rader fra `provider_verifications` for en EVALUERING: hver rad som ikke lar seg tolke erstattes av en sperrende syntetisk rad for sin provider (se `unreadableProviderVerification`). `unreadable` teller dem. Spørringen er alltid `provider = ANY(forespurte)`, så en rads
 * `provider` er en av de forespurte; kan den likevel ikke leses, sperres ALLE forespurte providere (verste antakelse).
 */
export function parseProviderRowsForEvaluation(tenantId: string, raws: readonly Record<string, unknown>[], requestedProviders: readonly string[]): { rows: ProviderVerificationRow[]; unreadable: number } {
  const rows: ProviderVerificationRow[] = [];
  let unreadable = 0;
  for (const raw of raws) {
    try {
      rows.push(toProviderVerificationRow(raw));
    } catch {
      unreadable += 1;
      const provider = raw["provider"];
      const attributed = typeof provider === "string" && requestedProviders.includes(provider) ? [provider] : [...requestedProviders];
      for (const p of attributed) rows.push(unreadableProviderVerification(tenantId, p));
    }
  }
  return { rows, unreadable };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ leseren gatewayen bruker

/** Maks antall kandidatrader per kall (org-rader for connectoren + personens egne delegerte): over dette er listen ikke til å stole på og kallet er utilgjengelig (fail closed). */
export const CONNECTION_CANDIDATES_MAX = 50;

/**
 * Kandidatene for et kall. Avsluttede rader (`revoked`/`retired`) bærer ingen ny informasjon ut over at de FINNES (de er aldri tilgjengelige, og en avviklet tilkobling forblir i registeret for alltid): derfor leses kun ÉN representant per
 * connector og avsluttet status (den sist endrede), slik at en connector med lang historikk aldri treffer taket `CONNECTION_CANDIDATES_MAX` og låser seg selv. Levende rader (pending/active/degraded/suspended) leses alle.
 * Representanten er PER CONNECTOR (fiksrunde 2, F1): et kall som treffer flere connectorer (delt ref + ukjent verktøy) vurderes per connector, så en NYERE avviklet rad hos den ene connectoren må aldri skjule den ELDRE connectorens avviklede rad (da ga porten `allow` der den fulle avgjørelsen er
 * `connection_retired`).
 */
const CANDIDATES_SQL = `WITH matched AS (
  SELECT ${connectionColumns("c")},
         pt.status AS member_status,
         (pt.valid_from IS NULL OR pt.valid_from <= now()) AS member_started,
         (pt.valid_to IS NULL OR pt.valid_to > now()) AS member_not_expired,
         o.lifecycle_state AS org_lifecycle_state,
         row_number() OVER (PARTITION BY c.connector_id, c.status ORDER BY c.status_changed_at DESC, c.connection_id) AS status_rank
    FROM service_connections c
    LEFT JOIN person_tenants pt ON pt.person_id = c.delegated_person_id AND pt.tenant_id = c.tenant_id
    LEFT JOIN organizations o ON o.tenant_id = c.tenant_id
   WHERE c.tenant_id = $1 AND c.environment = $2 AND c.connector_id = ANY($3::text[]) AND (c.mode <> 'delegated_user' OR c.delegated_person_id = $4)
)
SELECT ${CONNECTION_COLUMNS}, member_status, member_started, member_not_expired, org_lifecycle_state
  FROM matched
 WHERE status NOT IN ('revoked', 'retired') OR status_rank = 1
 ORDER BY connection_id
 LIMIT ${CONNECTION_CANDIDATES_MAX + 1}`;

/** Fakta for en delegert rad fra samme spørring: medlemskapet er brukbart kun med status `active` innenfor vinduet (samme avgjørelse som `membershipUsabilityFromWindow`); ukjent status er ikke brukbart. */
function delegatedFactsOf(raw: Record<string, unknown>): DelegatedFacts {
  const status = raw["member_status"];
  const usable = status === "active" && raw["member_started"] === true && raw["member_not_expired"] === true;
  const org = raw["org_lifecycle_state"];
  return { member_usable: usable, member_status: typeof status === "string" ? status : null, org_lifecycle_state: typeof org === "string" ? org : null };
}

export interface PgConnectionReaderOptions {
  readonly onInvalid?: ConnectionInvalidSink;
}

export class PgConnectionReader implements ConnectionReader {
  constructor(private readonly pool: pg.Pool, private readonly options: PgConnectionReaderOptions = {}) {}

  async candidates(query: { tenant_id: string; environment: string; connector_ids: readonly string[]; person_id: string }): Promise<ConnectionCandidates> {
    return withTenantTransaction(this.pool, query.tenant_id, async (client) => {
      const res = await client.query(CANDIDATES_SQL, [query.tenant_id, query.environment, [...query.connector_ids], query.person_id]);
      const raws = res.rows as Record<string, unknown>[];
      // For mange rader: listen er ikke til å stole på (fail closed): hver overskytende rad regnes som ugyldig.
      if (raws.length > CONNECTION_CANDIDATES_MAX) return { candidates: [], invalid: raws.length - CONNECTION_CANDIDATES_MAX };
      const candidates: ConnectionCandidate[] = [];
      let invalid = 0;
      for (const raw of raws) {
        try {
          const row = parseConnectionRow(raw, this.options.onInvalid);
          candidates.push({ row, facts: row.mode === "delegated_user" ? delegatedFactsOf(raw) : null });
        } catch {
          invalid += 1;
          reportInvalidConnection(this.options.onInvalid, { connection_id: connectionIdOfRaw(raw), kind: "row_invalid", columns: [] });
        }
      }
      return { candidates, invalid };
    });
  }

  async providerRows(query: { tenant_id: string; providers: readonly string[] }): Promise<readonly ProviderVerificationRow[]> {
    return withTenantTransaction(this.pool, query.tenant_id, async (client) => {
      const res = await client.query(
        `SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND provider = ANY($2::text[]) ORDER BY verification_id`, [query.tenant_id, [...query.providers]]
      );
      // En verifiseringsrad som ikke lar seg tolke blir en SPERRE (fail closed): en syntetisk, sperrende rad for provideren tar dens plass, så en annen godkjent rad aldri slipper funksjonen gjennom.
      return parseProviderRowsForEvaluation(query.tenant_id, res.rows as Record<string, unknown>[], query.providers).rows;
    });
  }
}

/** Revisjon via den ENE skriveren (`writeAudit`: skanner nyttelasten og reason sentralt). Hver oppføring skrives i en egen kort tenant-transaksjon. */
export class PgConnectionAuditSink implements ConnectionAuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async record(subject: ConnectionAuditSubject, entry: ConnectionAuditEntry): Promise<void> {
    await withTenantTransaction(this.pool, subject.tenant_id, (client) =>
      writeAudit(client, subject, {
        type: entry.type,
        ...(entry.decision !== undefined ? { decision: entry.decision } : {}),
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.tool_id !== undefined ? { tool_id: entry.tool_id } : {}),
        ...(entry.action !== undefined ? { action: entry.action } : {}),
        payload: entry.payload,
        ...(entry.task_id !== undefined ? { task_id: entry.task_id } : {}),
        ...(entry.trace_id !== undefined ? { trace_id: entry.trace_id } : {})
      })
    );
  }
}
