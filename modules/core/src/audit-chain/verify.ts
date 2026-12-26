import { createHash } from "node:crypto";
import type pg from "pg";
import { AUDIT_DOMAINS, AUDIT_GENESIS_PREV_HASH, auditAtTextSql, auditEventHash, type AuditDomain, type AuditHashFields } from "./hash.ts";
import { checkpointMessage, type CheckpointRecord, type CheckpointSigner, type CheckpointSink } from "./types.ts";

/**
 * WP-MC13b (TA2): verifisering av revisjonskjeden for ÉN tenant. Lesende: én `REPEATABLE READ READ ONLY`-transaksjon under runtime-rollen (RLS), så bildet er konsistent. Sinken leses FØR transaksjonen: et
 * sjekkpunkt skrives til sinken først etter at det er lagret i databasen, så alt sinken har ved lesetidspunktet finnes i øyeblikksbildet (ellers ville et nylig sjekkpunkt se ut som en avkortet historikk). Et
 * sjekkpunkt som mangler i en kvittert sink leses én gang til etter transaksjonen før det meldes (det kan være under skriving).
 * Funnene bærer kun koder, domene, sekvens og revisjons-ID, aldri innhold.
 */
export type AuditViolationCode =
  | "sequence_gap"
  | "prev_hash_mismatch"
  | "event_missing"
  | "event_hash_mismatch"
  | "unchained_event"
  | "genesis_inconsistent"
  | "legacy_mismatch"
  | "invalid_audit_id"
  | "checkpoint_gap"
  | "checkpoint_mismatch"
  | "checkpoint_beyond_head"
  | "signature_invalid"
  | "sink_mismatch"
  | "sink_beyond_head";

export type AuditWarningCode = "signature_unverifiable" | "signature_missing" | "sink_missing" | "sink_unreadable" | "sink_unacknowledged";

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
  /** Standard `VERIFY_LOCK_TIMEOUT`. */
  readonly lockTimeout?: string;
}

export const MAX_LISTED = 20;
const DEFAULT_BATCH = 500;
/** Genesis-digesten i sjekkpunkter for en tenant uten genesis. */
export const NO_GENESIS_DIGEST = "0".repeat(64);
/** En lås som holdes for lenge skal gi en synlig feil i runden, ikke en runde som aldri blir ferdig. */
export const VERIFY_LOCK_TIMEOUT = "30s";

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

/** Feltene hashen dekker utover `audit_id`, med `audit_events` som `e`. */
const HASHED_FIELDS_SQL = `e.tenant_id, ${auditAtTextSql("e")} AS at_text, e.person_id, e.session_id, e.device_id, e.type, e.decision, e.reason, e.tool_id, e.action, e.capability_class,
         e.payload::text AS payload_text, e.task_id, e.trace_id, e.actor_kind, e.process`;

/** Kun primærnøkkelen i betingelsen (RLS avgrenser tenanten): med tenant i betingelsen kan planleggeren velge (tenant_id, at)-indeksen og lese hele historikken for hver porsjon. */
const LEGACY_BATCH_SQL = `SELECT e.audit_id::text AS audit_id, ${HASHED_FIELDS_SQL} FROM audit_events e WHERE e.audit_id = ANY($1::bigint[]) ORDER BY e.audit_id`;

const CHAIN_BATCH_SQL = `
  SELECT c.audit_id::text AS audit_id, c.chain_seq::text AS chain_seq, c.prev_hash, c.event_hash, (e.audit_id IS NOT NULL) AS present,
         ${HASHED_FIELDS_SQL}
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
  readonly genesis_digest: string;
  readonly signer_id: string | null;
  readonly signature_alg: string | null;
  readonly signature: string | null;
  readonly chain_hash: string | null;
}

interface SinkState {
  readonly records: Map<AuditDomain, readonly CheckpointRecord[]>;
  /** Kvittert av eieren: kun da er en manglende post et varsel (en ukvittert sink varsles av runden selv). */
  readonly acknowledged: boolean;
}

async function readDomain(sink: CheckpointSink, tenantId: string, domain: AuditDomain, findings: Findings): Promise<readonly CheckpointRecord[]> {
  try {
    const listed = await sink.list(tenantId, domain);
    if (listed.unreadable > 0) findings.warning("sink_unreadable", domain);
    return listed.records;
  } catch {
    findings.warning("sink_unreadable", domain);
    return [];
  }
}

async function readSink(sink: CheckpointSink, tenantId: string, findings: Findings): Promise<SinkState> {
  let acknowledged = false;
  try {
    acknowledged = await sink.isAcknowledged();
  } catch {
    findings.warning("sink_unreadable", null);
  }
  const records = new Map<AuditDomain, readonly CheckpointRecord[]>();
  for (const domain of AUDIT_DOMAINS) records.set(domain, await readDomain(sink, tenantId, domain, findings));
  return { records, acknowledged };
}

export interface Genesis {
  readonly max: bigint;
  readonly count: bigint;
  readonly digest: string;
}

export async function readGenesis(client: pg.PoolClient, tenantId: string): Promise<Genesis | null> {
  const r = await client.query<{ max: string; count: string; digest: string }>(
    "SELECT legacy_max_audit_id::text AS max, legacy_count::text AS count, legacy_digest AS digest FROM audit_chain_genesis WHERE tenant_id = $1",
    [tenantId]
  );
  const row = r.rows[0];
  return row ? { max: BigInt(row.max), count: BigInt(row.count), digest: row.digest } : null;
}

/**
 * Radene eldre enn kjeden: antall og digest skal være uendret siden genesis, og ingen av dem (eller andre) kan ha `audit_id` <= 0 (identitetskolonnen starter på 1, så en slik rad er satt inn utenom). Uten genesis
 * skal det ikke finnes noen. Gir antallet.
 */
async function verifyLegacy(client: pg.PoolClient, tenantId: string, genesis: Genesis | null, findings: Findings, batchSize: number): Promise<number> {
  const max = genesis?.max ?? 0n;
  const ids = (await client.query<{ audit_id: string }>("SELECT audit_id::text AS audit_id FROM audit_events WHERE tenant_id = $1 AND audit_id <= $2 ORDER BY audit_events.audit_id", [tenantId, max.toString()])).rows.map((r) => r.audit_id);
  for (const id of ids) if (BigInt(id) <= 0n) findings.violation("invalid_audit_id", null, null, id);
  if (genesis === null && ids.length === 0) return 0;
  const digest = createHash("sha256");
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = await client.query<AuditHashFields>(LEGACY_BATCH_SQL, [ids.slice(i, i + batchSize)]);
    for (const row of batch.rows) digest.update(auditEventHash(AUDIT_GENESIS_PREV_HASH, "0", "legacy", row), "utf8");
  }
  if (genesis === null || BigInt(ids.length) !== genesis.count || digest.digest("hex") !== genesis.digest) findings.violation("legacy_mismatch", null, null, null);
  return ids.length;
}

type SignedRecord = Omit<CheckpointRecord, "created_at">;

async function signatureValid(signer: CheckpointSigner, row: SignedRecord): Promise<boolean> {
  return row.signature !== null && await signer.verify(checkpointMessage(row), row.signature).catch(() => false);
}

/**
 * Sjekkpunktene for ett domene, eldste først. Uten signerer: signerte poster kan ikke etterprøves. Med signerer: en ugyldig signatur er et brudd; poster NYERE enn den nyeste gyldig signerte (usignerte eller signert av en
 * annen) varsles. Eldre poster er dekket av den nyere signaturen (rot-hashen omfatter hele kjeden under den).
 */
async function checkSignatures(signer: CheckpointSigner | undefined, rows: readonly SignedRecord[], domain: AuditDomain, findings: Findings): Promise<void> {
  if (!signer) {
    if (rows.some((row) => row.signature !== null)) findings.warning("signature_unverifiable", domain);
    return;
  }
  let covered = -1;
  for (const [index, row] of rows.entries()) {
    if (row.signature === null || row.signer_id !== signer.signerId) continue;
    if (await signatureValid(signer, row)) covered = index;
    else findings.violation("signature_invalid", domain, row.to_seq, null);
  }
  for (const row of rows.slice(covered + 1)) {
    if (row.signature === null) findings.warning("signature_missing", domain);
    else if (row.signer_id !== signer.signerId) findings.warning("signature_unverifiable", domain);
  }
}

async function verifyOn(
  client: pg.PoolClient,
  tenantId: string,
  sink: SinkState,
  findings: Findings,
  options: VerifyOptions
): Promise<{ checked: number; legacyRows: number; missing: readonly { domain: AuditDomain; to_seq: string }[] }> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH;
  const genesis = await readGenesis(client, tenantId);
  const legacy = genesis?.max ?? 0n;
  const genesisDigest = genesis?.digest ?? NO_GENESIS_DIGEST;
  const legacyRows = await verifyLegacy(client, tenantId, genesis, findings, batchSize);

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
    const walked = await walkChain(client, tenantId, domain, CHAIN_START, null, findings, batchSize);
    checked += walked.checked;
    heads.set(domain, walked.head.seq);
  }

  const checkpoints = await client.query<CheckpointJoinRow>(
    `SELECT k.audit_domain, k.from_seq::text AS from_seq, k.to_seq::text AS to_seq, k.root_hash, k.genesis_legacy_max::text AS genesis_legacy_max, k.genesis_digest, k.signer_id, k.signature_alg, k.signature, c.event_hash AS chain_hash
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
    if (BigInt(row.genesis_legacy_max) !== legacy || row.genesis_digest !== genesisDigest) findings.violation("genesis_inconsistent", domain, row.to_seq, null);
  }
  for (const domain of AUDIT_DOMAINS) {
    await checkSignatures(options.signer, checkpoints.rows.filter((row) => row.audit_domain === domain).map((row) => ({ tenant_id: tenantId, ...row })), domain, findings);
  }

  const missing: { domain: AuditDomain; to_seq: string }[] = [];
  for (const domain of AUDIT_DOMAINS) {
    const records = sink.records.get(domain) ?? [];
    const inSink = new Set(records.map((r) => r.to_seq));
    if (sink.acknowledged) for (const row of checkpoints.rows) if (row.audit_domain === domain && !inSink.has(row.to_seq)) missing.push({ domain, to_seq: row.to_seq });
    if (records.length === 0) continue;
    const head = heads.get(domain) ?? 0n;
    const chain = await client.query<{ chain_seq: string; event_hash: string }>(
      "SELECT chain_seq::text AS chain_seq, event_hash FROM audit_event_chain WHERE tenant_id = $1 AND audit_domain = $2 AND chain_seq = ANY($3::bigint[])",
      [tenantId, domain, records.map((r) => r.to_seq)]
    );
    const hashes = new Map(chain.rows.map((r) => [r.chain_seq, r.event_hash]));
    for (const record of records) {
      if (BigInt(record.to_seq) > head) findings.violation("sink_beyond_head", domain, record.to_seq, null);
      else if (hashes.get(record.to_seq) !== record.root_hash) findings.violation("sink_mismatch", domain, record.to_seq, null);
      else if (!stored.has(`${domain}:${record.to_seq}`)) findings.violation("checkpoint_gap", domain, record.to_seq, null);
      if (BigInt(record.genesis_legacy_max) !== legacy || record.genesis_digest !== genesisDigest) findings.violation("genesis_inconsistent", domain, record.to_seq, null);
      if (record.signature !== null) {
        if (!options.signer || options.signer.signerId !== record.signer_id) findings.warning("signature_unverifiable", domain);
        else if (!await signatureValid(options.signer, record)) findings.violation("signature_invalid", domain, record.to_seq, null);
      }
    }
  }
  return { checked, legacyRows, missing };
}

/** Full verifisering av én tenant: kjeden, genesis, ukjedede rader, sjekkpunkter og (om satt) sinken. Kaster kun ved databasefeil. */
export async function verifyAuditTenant(pool: pg.Pool, tenantId: string, options: VerifyOptions = {}): Promise<TenantVerification> {
  const findings = new Findings();
  const sink: SinkState = options.sink ? await readSink(options.sink, tenantId, findings) : { records: new Map(), acknowledged: false };
  const client = await pool.connect();
  let result: Awaited<ReturnType<typeof verifyOn>>;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('lock_timeout', $2, true)", [tenantId, options.lockTimeout ?? VERIFY_LOCK_TIMEOUT]);
    result = await verifyOn(client, tenantId, sink, findings, options);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (options.sink && result.missing.length > 0) {
    const again = new Map<AuditDomain, Set<string>>();
    for (const domain of new Set(result.missing.map((m) => m.domain))) again.set(domain, new Set((await readDomain(options.sink, tenantId, domain, findings)).map((r) => r.to_seq)));
    for (const m of result.missing) if (!again.get(m.domain)?.has(m.to_seq)) findings.warning("sink_missing", m.domain);
  }
  return { tenant_id: tenantId, checked: result.checked, legacy_rows: result.legacyRows, violations: findings.violations, violation_count: findings.count, warnings: findings.warnings };
}
