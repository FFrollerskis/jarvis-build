import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { AUDIT_DOMAINS, type AuditDomain } from "./hash.ts";
import { checkpointMessage, type CheckpointRecord, type CheckpointSigner, type CheckpointSink } from "./types.ts";
import { CHAIN_START, Findings, walkChain, type AuditViolation, type ChainCursor } from "./verify.ts";

export interface CreateCheckpointsResult {
  readonly created: readonly CheckpointRecord[];
  /** Funn i det nye segmentet: et scope med funn får IKKE sjekkpunkt. */
  readonly violations: readonly AuditViolation[];
  /** Scope der en annen kjøring rakk først (ikke en feil). */
  readonly raced: number;
}

const CHECKPOINT_COLUMNS = `tenant_id, audit_domain, from_seq::text AS from_seq, to_seq::text AS to_seq, root_hash, genesis_legacy_max::text AS genesis_legacy_max,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, signer_id, signature_alg, signature`;

interface Segment {
  readonly from: bigint;
  readonly to: ChainCursor;
  readonly legacy: string;
}

/** Leser forrige sjekkpunkt og verifiserer det nye segmentet (under runtime-rollen, RLS). `null` = ingenting nytt eller funn. */
async function verifiedSegment(client: pg.PoolClient, tenantId: string, domain: AuditDomain, findings: Findings): Promise<Segment | null> {
  const last = (await client.query<{ to_seq: string; root_hash: string; chain_hash: string | null }>(
    `SELECT k.to_seq::text AS to_seq, k.root_hash, c.event_hash AS chain_hash
       FROM audit_checkpoints k LEFT JOIN audit_event_chain c ON c.tenant_id = k.tenant_id AND c.audit_domain = k.audit_domain AND c.chain_seq = k.to_seq
      WHERE k.tenant_id = $1 AND k.audit_domain = $2 ORDER BY k.to_seq DESC LIMIT 1`,
    [tenantId, domain]
  )).rows[0];
  if (last && last.chain_hash !== last.root_hash) {
    findings.violation("checkpoint_mismatch", domain, last.to_seq, null);
    return null;
  }
  const start: ChainCursor = last ? { seq: BigInt(last.to_seq), hash: last.root_hash } : CHAIN_START;
  const before = findings.count;
  const walked = await walkChain(client, tenantId, domain, start, null, findings);
  if (findings.count > before || walked.head.seq <= start.seq) return null;
  const legacy = (await client.query<{ legacy: string }>("SELECT coalesce((SELECT legacy_max_audit_id FROM audit_chain_genesis WHERE tenant_id = $1), 0)::text AS legacy", [tenantId])).rows[0]?.legacy ?? "0";
  return { from: start.seq + 1n, to: walked.head, legacy };
}

function isRace(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "23505" || ((err as Error).message ?? "").startsWith("audit_checkpoint_range");
}

/** Lager sjekkpunkter for alle scope med nye, verifiserte rader. Signerer hvis en signerer er satt; en feil hos signereren kaster (ingen usignert erstatning). */
export async function createCheckpoints(pool: pg.Pool, tenantId: string, options: { signer?: CheckpointSigner } = {}): Promise<CreateCheckpointsResult> {
  const findings = new Findings();
  const created: CheckpointRecord[] = [];
  let raced = 0;
  for (const domain of AUDIT_DOMAINS) {
    const segment = await withTenantTransaction(pool, tenantId, (client) => verifiedSegment(client, tenantId, domain, findings));
    if (!segment) continue;
    const base = {
      tenant_id: tenantId,
      audit_domain: domain,
      from_seq: segment.from.toString(),
      to_seq: segment.to.seq.toString(),
      root_hash: segment.to.hash,
      genesis_legacy_max: segment.legacy
    };
    const signature = options.signer ? await options.signer.sign(checkpointMessage(base)) : null;
    try {
      const inserted = await withTenantTransaction(pool, tenantId, (client) => client.query<CheckpointRecord>(
        `INSERT INTO audit_checkpoints (tenant_id, audit_domain, from_seq, to_seq, root_hash, genesis_legacy_max, signer_id, signature_alg, signature)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${CHECKPOINT_COLUMNS}`,
        [tenantId, domain, base.from_seq, base.to_seq, base.root_hash, base.genesis_legacy_max, signature === null ? null : options.signer?.signerId ?? null, signature === null ? null : options.signer?.algorithm ?? null, signature]
      ));
      const row = inserted.rows[0];
      if (row) created.push(row);
    } catch (err) {
      if (!isRace(err)) throw err;
      raced += 1;
    }
  }
  return { created, violations: findings.violations, raced };
}

/**
 * Skriver til sinken alle sjekkpunkter som er nyere enn det sinken har (per scope). Eldre hull fylles ALDRI: en sink som mangler gamle poster skal synes i verifiseringen, ikke repareres med data fra databasen som
 * kan være endret. Returnerer antall skrevne poster.
 */
export async function syncCheckpointsToSink(pool: pg.Pool, tenantId: string, sink: CheckpointSink): Promise<number> {
  let written = 0;
  for (const domain of AUDIT_DOMAINS) {
    const listed = await sink.list(tenantId, domain);
    const sinkMax = listed.records.reduce((max, r) => (BigInt(r.to_seq) > max ? BigInt(r.to_seq) : max), 0n);
    const rows = await withTenantTransaction(pool, tenantId, (client) => client.query<CheckpointRecord>(
      `SELECT ${CHECKPOINT_COLUMNS} FROM audit_checkpoints WHERE tenant_id = $1 AND audit_domain = $2 AND to_seq > $3 ORDER BY audit_checkpoints.to_seq LIMIT 1000`,
      [tenantId, domain, sinkMax.toString()]
    ));
    for (const row of rows.rows) {
      await sink.append(row);
      written += 1;
    }
  }
  return written;
}
