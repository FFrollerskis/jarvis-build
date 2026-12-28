import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { computeErasureFingerprint, hasRegistrationTable, registerDatabase, writeAudit } from "@jarvis/core";
import { ERASURE_NON_DELETION_KEYS, ErasureScopeSchema, reapplyErasureScope, type ErasureScope } from "@jarvis/erasure";

/**
 * Gjenanvendelse av slettinger etter en gjenoppretting (docs/DATA_ERASURE.md §8). En sikkerhetskopi tatt FØR en sletting inneholder fortsatt innholdet: etter lasting utføres derfor alle FULLFØRTE slettinger i den nyeste
 * slettejournalen (`erasure_requests`/`erasure_fingerprints`) som sikkerhetskopien ikke allerede har med, og journalen kopieres inn i den gjenopprettede databasen. Alt skjer i gjenopprettingens egen transaksjon: feiler noe
 * (journalen kan ikke leses, er eldre enn sikkerhetskopien eller har en ugyldig rad, eller en sletting går ikke gjennom), rulles hele gjenopprettingen tilbake og den er ikke fullført.
 */

/**
 * Hvor den nyeste slettejournalen hentes fra. Må oppgis: `database` = en database som fortsatt kan leses (f.eks. den gamle produksjonsbasen eller en nyere kopi lastet til en kladdebase), `backup` = mappen til en NYERE
 * logisk sikkerhetskopi, `none` = en uttrykkelig erklæring om at det ikke finnes noen nyere journal (da kan slettinger gjort ETTER sikkerhetskopien komme tilbake).
 */
export type ErasureLedgerSource =
  | { kind: "database"; pool: pg.Pool }
  | { kind: "backup"; dir: string }
  | { kind: "none" };

export interface ErasureLedger {
  kind: ErasureLedgerSource["kind"];
  requests: LedgerRequest[];
  fingerprints: LedgerFingerprint[];
}

interface LedgerRequest {
  request_id: string;
  tenant_id: string;
  scope_type: string;
  scope_summary: unknown;
  status: string;
  record_counts: unknown;
  retained?: unknown;
  actor_person_id: string | null;
  actor_device_id: string | null;
  started_at: string;
  completed_at: string | null;
}

interface LedgerFingerprint {
  fingerprint: string;
  tenant_id: string;
  source_type: string;
  source_instance_id: string;
  erasure_request_id: string;
}

export interface ErasureReapplyReport {
  ledger: ErasureLedgerSource["kind"];
  erasures_reapplied: number;
  rows_removed: number;
  knowledge_documents_removed: number;
}

// `to_jsonb(...)->'retained'`: en journal fra før kolonnen fantes (317) gir NULL i stedet for en feil.
const REQUEST_SQL = `SELECT request_id, tenant_id, scope_type, scope_summary, status, record_counts, to_jsonb(erasure_requests)->'retained' AS retained, actor_person_id, actor_device_id, started_at::text AS started_at, completed_at::text AS completed_at
  FROM erasure_requests WHERE status = 'completed' ORDER BY erasure_requests.completed_at, request_id`;

async function ledgerFromDatabase(pool: pg.Pool): Promise<ErasureLedger> {
  const client = await pool.connect();
  try {
    // En app-rolle ville fått 0 rader uten feil (RLS), og da ville ingenting blitt gjenanvendt: kun en rolle som ser alle tenanter kan lese journalen.
    const role = await client.query<{ all_rows: boolean }>("SELECT rolsuper OR rolbypassrls AS all_rows FROM pg_roles WHERE rolname = current_user");
    if (role.rows[0]?.all_rows !== true) throw new Error("restore_erasure_ledger_unreadable");
    const requests = (await client.query<LedgerRequest>(REQUEST_SQL)).rows;
    const fingerprints = (await client.query<LedgerFingerprint>("SELECT fingerprint, tenant_id, source_type, source_instance_id, erasure_request_id FROM erasure_fingerprints")).rows;
    return { kind: "database", requests, fingerprints };
  } finally {
    client.release();
  }
}

async function ledgerFile<Row>(dir: string, table: string): Promise<Row[]> {
  let content: string;
  try {
    content = await readFile(join(dir, `${table}.ndjson`), "utf8");
  } catch {
    throw new Error("restore_erasure_ledger_files_missing");
  }
  return content.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
}

/** Leser den nyeste slettejournalen FØR noe gjenopprettes; kaster hvis den ikke kan leses. */
export async function readErasureLedger(source: ErasureLedgerSource | undefined): Promise<ErasureLedger> {
  switch (source?.kind) {
    case "none":
      return { kind: "none", requests: [], fingerprints: [] };
    case "database":
      return ledgerFromDatabase(source.pool);
    case "backup": {
      const requests = (await ledgerFile<LedgerRequest>(source.dir, "erasure_requests")).filter((r) => r.status === "completed");
      requests.sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)) || a.request_id.localeCompare(b.request_id));
      return { kind: "backup", requests, fingerprints: await ledgerFile<LedgerFingerprint>(source.dir, "erasure_fingerprints") };
    }
    default:
      throw new Error("restore_erasure_ledger_required");
  }
}

function scopeOf(request: LedgerRequest): ErasureScope {
  const parsed = ErasureScopeSchema.safeParse(request.scope_summary);
  if (!parsed.success || parsed.data.type !== request.scope_type || parsed.data.tenant_id !== request.tenant_id) {
    throw new Error("restore_erasure_ledger_invalid");
  }
  return parsed.data;
}

async function copyLedger(client: pg.PoolClient, requests: readonly LedgerRequest[], fingerprints: readonly LedgerFingerprint[]): Promise<void> {
  for (const r of requests) {
    await client.query(
      `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, record_counts, retained, actor_person_id, actor_device_id, started_at, completed_at)
       VALUES ($1, $2, $3, $4, 'completed', $5, $6, $7, $8, $9, $10)
       ON CONFLICT (request_id) DO UPDATE SET status = 'completed', record_counts = EXCLUDED.record_counts, retained = EXCLUDED.retained, error = NULL, completed_at = EXCLUDED.completed_at
         WHERE erasure_requests.status <> 'completed'`,
      [r.request_id, r.tenant_id, r.scope_type, JSON.stringify(r.scope_summary), JSON.stringify(r.record_counts ?? {}), r.retained == null ? null : JSON.stringify(r.retained), r.actor_person_id, r.actor_device_id, r.started_at, r.completed_at]
    );
  }
  for (const f of fingerprints) {
    await client.query(
      `INSERT INTO erasure_fingerprints (fingerprint, tenant_id, source_type, source_instance_id, erasure_request_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, fingerprint) DO NOTHING`,
      [f.fingerprint, f.tenant_id, f.source_type, f.source_instance_id, f.erasure_request_id]
    );
  }
}

interface TenantReapply {
  erasures: number;
  rows: number;
  requestIds: string[];
}

/**
 * Kjøres i en ÅPEN transaksjon mot den gjenopprettede databasen, som en rolle som kan bytte til `jarvis_app` (superbrukeren restore bruker). Rekkefølge: triggere på, kontroll av at journalen er NYERE enn sikkerhetskopiens,
 * validering av alle rader, journalen kopieres inn, slettingene utføres (som app-rollen, så RLS begrenser omfanget), kunnskapsdokumenter med fingeravtrykk fjernes, og alt registreres i revisjonsloggen per tenant.
 */
export async function applyErasureLedger(client: pg.PoolClient, ledger: ErasureLedger): Promise<ErasureReapplyReport> {
  await client.query("SET LOCAL session_replication_role = origin");
  const reflected = new Set((await client.query<{ request_id: string }>("SELECT request_id FROM erasure_requests WHERE status = 'completed'")).rows.map((r) => r.request_id));
  // Journalrader slettes aldri: en nyere journal har derfor alle sletting(er) sikkerhetskopien selv har fullført. Mangler noen, er det feil (eller eldre) journal.
  if (ledger.kind !== "none") {
    const newer = new Set(ledger.requests.map((r) => r.request_id));
    if ([...reflected].some((id) => !newer.has(id))) throw new Error("restore_erasure_ledger_older_than_backup");
  }
  const tenants = (await client.query<{ tenant_id: string }>("SELECT tenant_id FROM tenants ORDER BY tenant_id")).rows.map((r) => r.tenant_id);
  const restored = new Set(tenants);
  // En tenant som er opprettet etter sikkerhetskopien har ingenting å slette her.
  const pending = ledger.requests.filter((r) => restored.has(r.tenant_id) && !reflected.has(r.request_id));
  const scopes = pending.map(scopeOf);
  const known = new Set([...reflected, ...pending.map((r) => r.request_id)]);
  await copyLedger(client, pending, ledger.fingerprints.filter((f) => restored.has(f.tenant_id) && known.has(f.erasure_request_id)));

  const perTenant = new Map<string, TenantReapply>();
  await client.query("SET LOCAL ROLE jarvis_app");
  for (const [index, request] of pending.entries()) {
    const counts = await reapplyErasureScope(client, scopes[index]!, request.retained);
    const entry = perTenant.get(request.tenant_id) ?? { erasures: 0, rows: 0, requestIds: [] };
    entry.erasures += 1;
    entry.rows += Object.entries(counts).reduce((sum, [table, n]) => (ERASURE_NON_DELETION_KEYS.has(table) ? sum : sum + n), 0);
    entry.requestIds.push(request.request_id);
    perTenant.set(request.tenant_id, entry);
  }
  await client.query("RESET ROLE");
  await client.query("SELECT set_config('jarvis.erasure_in_progress', '', true), set_config('jarvis.memory_spaces', '', true)");

  const knowledge = await reapplyErasuresAfterRestore(client);
  let rowsRemoved = 0;
  for (const tenantId of tenants) {
    const entry = perTenant.get(tenantId) ?? { erasures: 0, rows: 0, requestIds: [] };
    rowsRemoved += entry.rows;
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    await writeAudit(client, { tenant_id: tenantId, person_id: "system-restore" }, {
      type: "security.restore_erasures_reapplied",
      reason: `ledger_${ledger.kind}`,
      payload: {
        ledger: ledger.kind,
        erasures_reapplied: entry.erasures,
        rows_removed: entry.rows,
        knowledge_documents_removed: knowledge.by_tenant[tenantId] ?? 0,
        request_ids: entry.requestIds.slice(0, 100)
      }
    });
  }
  return { ledger: ledger.kind, erasures_reapplied: pending.length, rows_removed: rowsRemoved, knowledge_documents_removed: knowledge.removed };
}

/** Nyeste tidspunkt i journalen og i den gjenopprettede basen (rå tekst fra revisjonsloggen), til utskrift. */
export interface LedgerFreshness {
  ledger_newest_at: string | null;
  target_newest_at: string | null;
}

/** Journalkilden kan ikke vise at den er nyere enn basen. Meldingen er en fast kode; tidspunktene følger med. */
export class RestoreLedgerCheckError extends Error {
  constructor(code: string, readonly freshness: LedgerFreshness) {
    super(code);
    this.name = "RestoreLedgerCheckError";
  }
}

interface AuditRow {
  audit_id: string;
  tenant_id: string;
  type: string;
  at: string;
  process?: string | null;
}

/** Radene gjenopprettingen selv eller migreringen skriver teller ikke: de finnes ikke i noen annen journal. */
const OWN_ROW_TYPE = "security.restore_erasures_reapplied";
const NOT_OWN_ROWS = `type <> '${OWN_ROW_TYPE}' AND (process IS NULL OR process NOT LIKE 'migrate%')`;
const NEWEST_AUDIT_SQL = `SELECT audit_id::text AS audit_id, tenant_id, type, at::text AS at FROM audit_events WHERE ${NOT_OWN_ROWS} ORDER BY audit_events.audit_id DESC LIMIT 1`;

/**
 * Journalen må være den gjenopprettede basens egen historie OG gå forbi den: kilden må inneholde basens nyeste revisjonsrad (samme id, tenant, type og tidspunkt) og ha minst én nyere. Ellers er den en tom, fremmed, eldre eller den samme
 * journalen, og slettinger gjort etter sikkerhetskopien ville kommet tilbake uten at noen fikk vite det.
 */
async function assertLedgerCoversTarget(target: pg.PoolClient, source: ErasureLedgerSource): Promise<LedgerFreshness> {
  const newestInTarget = (await target.query<AuditRow>(NEWEST_AUDIT_SQL)).rows[0];
  const freshness: LedgerFreshness = { ledger_newest_at: null, target_newest_at: newestInTarget?.at ?? null };
  if (source.kind === "none") return freshness;
  let newestInSource: AuditRow | undefined;
  let contains: (row: AuditRow) => Promise<boolean>;
  if (source.kind === "database") {
    newestInSource = (await source.pool.query<AuditRow>(NEWEST_AUDIT_SQL)).rows[0];
    contains = async (row) =>
      ((await source.pool.query("SELECT 1 FROM audit_events WHERE audit_id = $1 AND tenant_id = $2 AND type = $3 AND at = $4::timestamptz", [row.audit_id, row.tenant_id, row.type, row.at])).rowCount ?? 0) > 0;
  } else {
    const rows = (await ledgerFile<AuditRow>(source.dir, "audit_events")).filter((r) => r.type !== OWN_ROW_TYPE && !String(r.process ?? "").startsWith("migrate"));
    for (const r of rows) if (newestInSource === undefined || BigInt(r.audit_id) > BigInt(newestInSource.audit_id)) newestInSource = r;
    contains = async (row) => {
      const same = rows.find((r) => String(r.audit_id) === row.audit_id && r.tenant_id === row.tenant_id && r.type === row.type);
      return same !== undefined && (await target.query<{ same: boolean }>("SELECT $1::timestamptz = $2::timestamptz AS same", [same.at, row.at])).rows[0]!.same;
    };
  }
  freshness.ledger_newest_at = newestInSource?.at ?? null;
  if (newestInTarget === undefined) throw new RestoreLedgerCheckError("restore_target_has_no_audit_rows", freshness);
  if (!(await contains(newestInTarget))) throw new RestoreLedgerCheckError("restore_erasure_ledger_missing_newest_row", freshness);
  if (newestInSource === undefined || BigInt(newestInSource.audit_id) <= BigInt(newestInTarget.audit_id)) throw new RestoreLedgerCheckError("restore_erasure_ledger_not_newer", freshness);
  return freshness;
}

/**
 * For en database som er gjenopprettet utenfor `BackupService` (fra en databasedump): samme gjenanvendelse i en egen transaksjon, og basen registreres i SAMME transaksjon (`migrate` nekter ellers, se `database-registration.ts`). Kaster (og
 * endrer ingenting) hvis noe feiler, herunder at journalkilden ikke kan vise at den er nyere enn basen (`assertLedgerCoversTarget`).
 */
export async function reapplyErasuresToRestoredDatabase(targetPool: pg.Pool, source: ErasureLedgerSource | undefined): Promise<ErasureReapplyReport & LedgerFreshness> {
  const ledger = await readErasureLedger(source);
  const client = await targetPool.connect();
  try {
    await client.query("BEGIN");
    if (!(await hasRegistrationTable(client))) throw new Error("restore_target_not_migrated");
    const freshness = await assertLedgerCoversTarget(client, source!);
    const report = await applyErasureLedger(client, ledger);
    await registerDatabase(client);
    await client.query("COMMIT");
    return { ...report, ...freshness };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Q-20 restore-erasure-kontrakt: fjerner gjenopprettede knowledge-dokumenter (og embeddings) som matcher et slette-fingeravtrykk i `erasure_fingerprints` (ledgeren har aldri selve innholdet, se `computeErasureFingerprint`).
 * Idempotent. Kryssgår flere tenants med vilje: dette er administrativt vedlikehold som admin, ikke en app-runtime-sti.
 */
export async function reapplyErasuresAfterRestore(adminDb: pg.Pool | pg.PoolClient): Promise<{ removed: number; by_tenant: Record<string, number> }> {
  const by_tenant: Record<string, number> = {};
  const { rows: fingerprints } = await adminDb.query<{ tenant_id: string; fingerprint: string }>(
    "SELECT tenant_id, fingerprint FROM erasure_fingerprints"
  );
  if (fingerprints.length === 0) {
    return { removed: 0, by_tenant };
  }
  const erased = new Set(fingerprints.map((f) => `${f.tenant_id}:${f.fingerprint}`));

  const { rows: docs } = await adminDb.query<{
    knowledge_document_id: string;
    tenant_id: string;
    source_type: string;
    source_instance_id: string;
    external_id: string;
  }>("SELECT knowledge_document_id, tenant_id, source_type, source_instance_id, external_id FROM knowledge_documents");

  let removed = 0;
  for (const doc of docs) {
    const fingerprint = computeErasureFingerprint(doc.tenant_id, doc.source_type, doc.source_instance_id, doc.external_id);
    if (!erased.has(`${doc.tenant_id}:${fingerprint}`)) continue;
    await adminDb.query("DELETE FROM knowledge_embeddings WHERE knowledge_document_id = $1", [doc.knowledge_document_id]);
    await adminDb.query("DELETE FROM knowledge_documents WHERE knowledge_document_id = $1", [doc.knowledge_document_id]);
    removed += 1;
    by_tenant[doc.tenant_id] = (by_tenant[doc.tenant_id] ?? 0) + 1;
  }
  return { removed, by_tenant };
}
