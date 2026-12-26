import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { AUDIT_DOMAINS, type AuditDomain } from "./hash.ts";
import { checkpointMessage, type CheckpointRecord, type CheckpointSigner, type CheckpointSink } from "./types.ts";
import { CHAIN_START, Findings, NO_GENESIS_DIGEST, VERIFY_LOCK_TIMEOUT, readGenesis, walkChain, type AuditViolation, type ChainCursor } from "./verify.ts";

export interface CreateCheckpointsResult {
  readonly created: readonly CheckpointRecord[];
  /** Funn i det nye segmentet: et scope med funn får IKKE sjekkpunkt. */
  readonly violations: readonly AuditViolation[];
  /** Scope der en annen kjøring rakk først (ikke en feil). */
  readonly raced: number;
}

const CHECKPOINT_COLUMNS = `tenant_id, audit_domain, from_seq::text AS from_seq, to_seq::text AS to_seq, root_hash, genesis_legacy_max::text AS genesis_legacy_max, genesis_digest,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, signer_id, signature_alg, signature`;

interface Segment {
  readonly from: bigint;
  readonly to: ChainCursor;
  readonly legacy: string;
  readonly digest: string;
}

/** Som `withTenantTransaction`, men en lås som holdes for lenge gir en feil i stedet for en runde som aldri blir ferdig. */
function inTenant<T>(pool: pg.Pool, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>, lockTimeout: string = VERIFY_LOCK_TIMEOUT): Promise<T> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    await client.query("SELECT set_config('lock_timeout', $1, true)", [lockTimeout]);
    return fn(client);
  });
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
  const genesis = await readGenesis(client, tenantId);
  return { from: start.seq + 1n, to: walked.head, legacy: (genesis?.max ?? 0n).toString(), digest: genesis?.digest ?? NO_GENESIS_DIGEST };
}

function isRace(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "23505" || ((err as Error).message ?? "").startsWith("audit_checkpoint_range");
}

/**
 * Lager sjekkpunkter for alle scope med nye, verifiserte rader. Signerer hvis en signerer er satt; en feil hos signereren kaster (ingen usignert erstatning). Med `sink` skrives hvert NYE sjekkpunkt dit straks det er
 * lagret (runden sperrer for en ukvittert sink ved hver tilføying); eldre poster skrives ALDRI herfra, så en tapt sink fylles ikke stille igjen.
 */
export async function createCheckpoints(pool: pg.Pool, tenantId: string, options: { signer?: CheckpointSigner; sink?: Pick<CheckpointSink, "append">; lockTimeout?: string } = {}): Promise<CreateCheckpointsResult> {
  const findings = new Findings();
  const created: CheckpointRecord[] = [];
  let raced = 0;
  for (const domain of AUDIT_DOMAINS) {
    const segment = await inTenant(pool, tenantId, (client) => verifiedSegment(client, tenantId, domain, findings), options.lockTimeout);
    if (!segment) continue;
    const base = {
      tenant_id: tenantId,
      audit_domain: domain,
      from_seq: segment.from.toString(),
      to_seq: segment.to.seq.toString(),
      root_hash: segment.to.hash,
      genesis_legacy_max: segment.legacy,
      genesis_digest: segment.digest
    };
    const signature = options.signer ? await options.signer.sign(checkpointMessage(base)) : null;
    let row: CheckpointRecord | undefined;
    try {
      row = (await inTenant(pool, tenantId, (client) => client.query<CheckpointRecord>(
        `INSERT INTO audit_checkpoints (tenant_id, audit_domain, from_seq, to_seq, root_hash, genesis_legacy_max, genesis_digest, signer_id, signature_alg, signature)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING ${CHECKPOINT_COLUMNS}`,
        [tenantId, domain, base.from_seq, base.to_seq, base.root_hash, base.genesis_legacy_max, base.genesis_digest, signature === null ? null : options.signer?.signerId ?? null, signature === null ? null : options.signer?.algorithm ?? null, signature]
      ), options.lockTimeout)).rows[0];
    } catch (err) {
      if (!isRace(err)) throw err;
      raced += 1;
    }
    if (row) {
      created.push(row);
      await options.sink?.append([row]);
    }
  }
  return { created, violations: findings.violations, raced };
}

/** Sjekkpunktene databasen har og sinken mangler (eldste først pr. domene). Brukes av eierens kvittering. */
export async function checkpointsMissingFromSink(pool: pg.Pool, tenantId: string, sink: CheckpointSink): Promise<CheckpointRecord[]> {
  const missing: CheckpointRecord[] = [];
  for (const domain of AUDIT_DOMAINS) {
    const present = new Set((await sink.list(tenantId, domain)).records.map((r) => r.to_seq));
    const rows = await inTenant(pool, tenantId, (client) => client.query<CheckpointRecord>(
      `SELECT ${CHECKPOINT_COLUMNS} FROM audit_checkpoints WHERE tenant_id = $1 AND audit_domain = $2 ORDER BY audit_checkpoints.to_seq`,
      [tenantId, domain]
    ));
    missing.push(...rows.rows.filter((row) => !present.has(row.to_seq)));
  }
  return missing;
}
