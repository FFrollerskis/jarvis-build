import type pg from "pg";
import { AUDIT_DOMAINS, AUDIT_GENESIS_PREV_HASH, auditAtTextSql, auditEventHash, type AuditDomain, type AuditHashFields } from "./hash.ts";
import { checkpointMessage, type CheckpointRecord, type CheckpointSigner, type CheckpointSink } from "./types.ts";

/**
 * WP-MC13b (TA2): verifisering av revisjonskjeden for ÉN tenant. Lesende: én `REPEATABLE READ READ ONLY`-transaksjon under runtime-rollen (RLS), så bildet er konsistent. Sinken leses FØR transaksjonen: et
 * sjekkpunkt skrives til sinken først etter at det er lagret i databasen, så alt sinken har ved lesetidspunktet finnes i øyeblikksbildet (ellers ville et nylig sjekkpunkt se ut som en avkortet historikk).
 * Funnene bærer kun koder, domene, sekvens og revisjons-ID, aldri innhold.
 */
export type AuditViolationCode =
  | "sequence_gap"
  | "prev_hash_mismatch"
  | "event_missing"
  | "event_hash_mismatch"
  | "unchained_event"
  | "genesis_inconsistent"
  | "checkpoint_gap"
  | "checkpoint_mismatch"
  | "checkpoint_beyond_head"
  | "signature_invalid"
  | "sink_mismatch"
  | "sink_beyond_head";

export type AuditWarningCode = "signature_unverifiable" | "sink_missing" | "sink_unreadable";

export interface AuditViolation {
  readonly code: AuditViolationCode;
  readonly domain: AuditDomain | null;
  readonly chain_seq: string | null;
  readonly audit_id: string | null;
}

export interface AuditWarning {
  readonly code: AuditWarningCode;
  readonly domain: AuditDomain | null;
}

export interface TenantVerification {
  readonly tenant_id: string;
  /** Kjederader som er regnet på nytt. */
  readonly checked: number;
  /** Rader eldre enn kjeden (ikke beskyttet, PARTIAL). */
  readonly legacy_rows: number;
  /** De første funnene (høyst `MAX_LISTED`); `violation_count` teller alle. */
  readonly violations: readonly AuditViolation[];
  readonly violation_count: number;
  readonly warnings: readonly AuditWarning[];
}

export interface VerifyOptions {
  readonly sink?: CheckpointSink;
  readonly signer?: CheckpointSigner;
  readonly batchSize?: number;
}

export const MAX_LISTED = 20;
const DEFAULT_BATCH = 500;

/** Samler funn med tak på listen (tellingen er uten tak). */
export class Findings {
  readonly violations: AuditViolation[] = [];
  readonly warnings: AuditWarning[] = [];
  count = 0;

  violation(code: AuditViolationCode, domain: AuditDomain | null, chainSeq: string | null, auditId: string | null): void {
    this.count += 1;
    if (this.violations.length < MAX_LISTED) this.violations.push({ code, domain, chain_seq: chainSeq, audit_id: auditId });
  }

  warning(code: AuditWarningCode, domain: AuditDomain | null): void {
    if (!this.warnings.some((w) => w.code === code && w.domain === domain)) this.warnings.push({ code, domain });
  }
}

interface ChainJoinRow extends AuditHashFields {
  readonly chain_seq: string;
  readonly prev_hash: string;
  readonly event_hash: string;
  readonly present: boolean;
}

const CHAIN_BATCH_SQL = `
  SELECT c.audit_id::text AS audit_id, c.chain_seq::text AS chain_seq, c.prev_hash, c.event_hash, (e.audit_id IS NOT NULL) AS present,
         e.tenant_id, ${auditAtTextSql("e")} AS at_text, e.person_id, e.session_id, e.device_id, e.type, e.decision, e.reason, e.tool_id, e.action, e.capability_class,
         e.payload::text AS payload_text, e.task_id, e.trace_id, e.actor_kind, e.process
    FROM audit_event_chain c
    LEFT JOIN audit_events e ON e.audit_id = c.audit_id AND e.tenant_id = c.tenant_id
   WHERE c.tenant_id = $1 AND c.audit_domain = $2 AND c.chain_seq > $3
   ORDER BY c.chain_seq
   LIMIT $4`;

export interface ChainCursor {
  readonly seq: bigint;
  readonly hash: string;
}

/** Starten på et scope: ingen rader ennå, forrige hash er nuller. */
export const CHAIN_START: ChainCursor = Object.freeze({ seq: 0n, hash: AUDIT_GENESIS_PREV_HASH });

/**
 * Går gjennom kjeden for ett scope fra `start` (utelukket) til `upTo` (inkludert; `null` = til hodet) og regner hver hash på nytt. Ett funn pr. ødelagt ledd: neste rad måles mot den LAGREDE hashen, så ett
 * inngrep gir ikke et skred av følgefunn.
 */
export async function walkChain(
  client: pg.PoolClient,
  tenantId: string,
  domain: AuditDomain,
  start: ChainCursor,
  upTo: bigint | null,
  findings: Findings,
  batchSize = DEFAULT_BATCH
): Promise<{ head: ChainCursor; checked: number }> {
  let cursor = start.seq;
  let expectedPrev = start.hash;
  let checked = 0;
  let head = start;
  for (;;) {
    const batch = await client.query<ChainJoinRow>(CHAIN_BATCH_SQL, [tenantId, domain, cursor.toString(), batchSize]);
    for (const row of batch.rows) {
      const seq = BigInt(row.chain_seq);
      if (upTo !== null && seq > upTo) return { head, checked };
      checked += 1;
      if (seq !== cursor + 1n) findings.violation("sequence_gap", domain, row.chain_seq, row.audit_id);
      else if (row.prev_hash !== expectedPrev) findings.violation("prev_hash_mismatch", domain, row.chain_seq, row.audit_id);
      if (!row.present) findings.violation("event_missing", domain, row.chain_seq, row.audit_id);
      else if (auditEventHash(row.prev_hash, row.chain_seq, domain, row) !== row.event_hash) findings.violation("event_hash_mismatch", domain, row.chain_seq, row.audit_id);
      cursor = seq;
      expectedPrev = row.event_hash;
      head = { seq, hash: row.event_hash };
    }
    if (batch.rows.length < batchSize) return { head, checked };
  }
}

interface CheckpointJoinRow {
  readonly audit_domain: AuditDomain;
  readonly from_seq: string;
  readonly to_seq: string;
  readonly root_hash: string;
  readonly genesis_legacy_max: string;
  readonly signer_id: string | null;
  readonly signature_alg: string | null;
  readonly signature: string | null;
  readonly chain_hash: string | null;
}

async function readSink(sink: CheckpointSink, tenantId: string, findings: Findings): Promise<Map<AuditDomain, readonly CheckpointRecord[]>> {
  const out = new Map<AuditDomain, readonly CheckpointRecord[]>();
  for (const domain of AUDIT_DOMAINS) {
    try {
      const listed = await sink.list(tenantId, domain);
      if (listed.unreadable > 0) findings.warning("sink_unreadable", domain);
      out.set(domain, listed.records);
    } catch {
      findings.warning("sink_unreadable", domain);
      out.set(domain, []);
    }
  }
  return out;
}

async function legacyMax(client: pg.PoolClient, tenantId: string): Promise<bigint> {
  const r = await client.query<{ legacy_max_audit_id: string }>("SELECT legacy_max_audit_id::text AS legacy_max_audit_id FROM audit_chain_genesis WHERE tenant_id = $1", [tenantId]);
  return r.rows[0] ? BigInt(r.rows[0].legacy_max_audit_id) : 0n;
}

async function checkSignature(signer: CheckpointSigner | undefined, row: Omit<CheckpointRecord, "created_at">, domain: AuditDomain, findings: Findings): Promise<void> {
  if (row.signature === null) return;
  if (!signer || signer.signerId !== row.signer_id) {
    findings.warning("signature_unverifiable", domain);
    return;
  }
  const valid = await signer.verify(checkpointMessage(row), row.signature).catch(() => false);
  if (!valid) findings.violation("signature_invalid", domain, row.to_seq, null);
}

async function verifyOn(client: pg.PoolClient, tenantId: string, sinkRecords: Map<AuditDomain, readonly CheckpointRecord[]>, findings: Findings, options: VerifyOptions): Promise<{ checked: number; legacyRows: number }> {
  const legacy = await legacyMax(client, tenantId);
  const legacyRows = Number((await client.query<{ n: string }>("SELECT count(*)::text AS n FROM audit_events WHERE tenant_id = $1 AND audit_id <= $2", [tenantId, legacy.toString()])).rows[0]?.n ?? "0");

  // Kjederader for rader fra FØR kjeden finnes ikke: de er enten vasket inn eller grensen er senket.
  const early = await client.query<{ audit_id: string }>("SELECT c.audit_id::text AS audit_id FROM audit_event_chain c WHERE c.tenant_id = $1 AND c.audit_id <= $2 ORDER BY c.audit_id LIMIT $3", [tenantId, legacy.toString(), MAX_LISTED]);
  for (const row of early.rows) findings.violation("genesis_inconsistent", null, null, row.audit_id);

  const unchained = await client.query<{ audit_id: string; total: string }>(
    `SELECT e.audit_id::text AS audit_id, count(*) OVER ()::text AS total
       FROM audit_events e LEFT JOIN audit_event_chain c ON c.audit_id = e.audit_id
      WHERE e.tenant_id = $1 AND e.audit_id > $2 AND c.audit_id IS NULL
      ORDER BY e.audit_id LIMIT $3`,
    [tenantId, legacy.toString(), MAX_LISTED]
  );
  for (const row of unchained.rows) findings.violation("unchained_event", null, null, row.audit_id);
  const extraUnchained = Number(unchained.rows[0]?.total ?? "0") - unchained.rows.length;
  findings.count += extraUnchained > 0 ? extraUnchained : 0;

  let checked = 0;
  const heads = new Map<AuditDomain, bigint>();
  for (const domain of AUDIT_DOMAINS) {
    const walked = await walkChain(client, tenantId, domain, CHAIN_START, null, findings, options.batchSize);
    checked += walked.checked;
    heads.set(domain, walked.head.seq);
  }

  const checkpoints = await client.query<CheckpointJoinRow>(
    `SELECT k.audit_domain, k.from_seq::text AS from_seq, k.to_seq::text AS to_seq, k.root_hash, k.genesis_legacy_max::text AS genesis_legacy_max, k.signer_id, k.signature_alg, k.signature, c.event_hash AS chain_hash
       FROM audit_checkpoints k
       LEFT JOIN audit_event_chain c ON c.tenant_id = k.tenant_id AND c.audit_domain = k.audit_domain AND c.chain_seq = k.to_seq
      WHERE k.tenant_id = $1
      ORDER BY k.audit_domain, k.to_seq`,
    [tenantId]
  );
  const previousTo = new Map<AuditDomain, bigint>();
  const stored = new Set<string>();
  for (const row of checkpoints.rows) {
    const domain = row.audit_domain;
    const to = BigInt(row.to_seq);
    stored.add(`${domain}:${row.to_seq}`);
    if (BigInt(row.from_seq) !== (previousTo.get(domain) ?? 0n) + 1n) findings.violation("checkpoint_gap", domain, row.from_seq, null);
    previousTo.set(domain, to);
    if (to > (heads.get(domain) ?? 0n) || row.chain_hash === null) findings.violation("checkpoint_beyond_head", domain, row.to_seq, null);
    else if (row.chain_hash !== row.root_hash) findings.violation("checkpoint_mismatch", domain, row.to_seq, null);
    if (BigInt(row.genesis_legacy_max) !== legacy) findings.violation("genesis_inconsistent", domain, row.to_seq, null);
    await checkSignature(options.signer, { tenant_id: tenantId, ...row }, domain, findings);
  }

  for (const domain of AUDIT_DOMAINS) {
    const records = sinkRecords.get(domain) ?? [];
    if (records.length === 0) continue;
    const head = heads.get(domain) ?? 0n;
    const chain = await client.query<{ chain_seq: string; event_hash: string }>(
      "SELECT chain_seq::text AS chain_seq, event_hash FROM audit_event_chain WHERE tenant_id = $1 AND audit_domain = $2 AND chain_seq = ANY($3::bigint[])",
      [tenantId, domain, records.map((r) => r.to_seq)]
    );
    const hashes = new Map(chain.rows.map((r) => [r.chain_seq, r.event_hash]));
    let sinkMax = 0n;
    for (const record of records) {
      const to = BigInt(record.to_seq);
      if (to > sinkMax) sinkMax = to;
      if (to > head) findings.violation("sink_beyond_head", domain, record.to_seq, null);
      else if (hashes.get(record.to_seq) !== record.root_hash) findings.violation("sink_mismatch", domain, record.to_seq, null);
      else if (!stored.has(`${domain}:${record.to_seq}`)) findings.violation("checkpoint_gap", domain, record.to_seq, null);
      if (BigInt(record.genesis_legacy_max) !== legacy) findings.violation("genesis_inconsistent", domain, record.to_seq, null);
      await checkSignature(options.signer, record, domain, findings);
    }
    const inSink = new Set(records.map((r) => r.to_seq));
    if (checkpoints.rows.some((row) => row.audit_domain === domain && !inSink.has(row.to_seq) && BigInt(row.to_seq) < sinkMax)) findings.warning("sink_missing", domain);
  }
  return { checked, legacyRows };
}

/** Full verifisering av én tenant: kjeden, genesis, ukjedede rader, sjekkpunkter og (om satt) sinken. Kaster kun ved databasefeil. */
export async function verifyAuditTenant(pool: pg.Pool, tenantId: string, options: VerifyOptions = {}): Promise<TenantVerification> {
  const findings = new Findings();
  const sinkRecords = options.sink ? await readSink(options.sink, tenantId, findings) : new Map<AuditDomain, readonly CheckpointRecord[]>();
  const client = await pool.connect();
  let result: { checked: number; legacyRows: number };
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    result = await verifyOn(client, tenantId, sinkRecords, findings, options);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return { tenant_id: tenantId, checked: result.checked, legacy_rows: result.legacyRows, violations: findings.violations, violation_count: findings.count, warnings: findings.warnings };
}
