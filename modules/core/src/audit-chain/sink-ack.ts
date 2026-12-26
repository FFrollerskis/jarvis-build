import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { checkpointsMissingFromSink } from "./checkpoints.ts";
import { enumerateAuditTenants, errorCode } from "./cycle.ts";
import type { CheckpointRecord, CheckpointSigner, CheckpointSink } from "./types.ts";
import { verifyAuditTenant } from "./verify.ts";

/**
 * WP-MC13b: EIERENS KVITTERING for en ny eller tapt sjekkpunktsink. Alle tenanter verifiseres først (database mot sink). Uten `apply` gjøres ingenting. Har en tenant brudd, skrives ingenting med mindre eieren
 * eksplisitt godtar dem (`acceptViolations`); en tenant som ikke kan verifiseres stopper alltid. Ved skriving kvitteres sinken, manglende sjekkpunkter tilføyes, og hver berørt tenant får en revisjonsrad.
 * Poster sinken alt har overskrives aldri: en sink som motsier databasen må flyttes til side (den er bevis), ikke «rettes».
 */
export interface SinkAcknowledgement {
  readonly tenants: number;
  /** Brudd pr. tenant (kun koder). */
  readonly violations: readonly { tenant_id: string; codes: readonly string[] }[];
  /** Tenanter/oppslag som feilet (kun koder): da skrives ingenting. */
  readonly errors: readonly { tenant_id: string | null; code: string }[];
  /** Sjekkpunkter databasen har og sinken manglet før kjøringen. */
  readonly missing: number;
  readonly written: number;
  readonly was_acknowledged: boolean;
  readonly acknowledged: boolean;
}

export interface AcknowledgeOptions {
  readonly apply: boolean;
  readonly acceptViolations?: boolean;
  readonly signer?: CheckpointSigner;
  /** Personen kvitteringen merkes med (eieren). */
  readonly personId?: string;
}

export async function acknowledgeCheckpointSink(pool: pg.Pool, sink: CheckpointSink, options: AcknowledgeOptions): Promise<SinkAcknowledgement> {
  const wasAcknowledged = await sink.isAcknowledged();
  const listed = await enumerateAuditTenants(pool, sink);
  const errors: { tenant_id: string | null; code: string }[] = [...listed.errors];
  if (listed.truncated) errors.push({ tenant_id: null, code: "tenant_list_truncated" });
  const violations: { tenant_id: string; codes: string[] }[] = [];
  const missing = new Map<string, readonly CheckpointRecord[]>();
  for (const tenantId of listed.tenants) {
    try {
      const verified = await verifyAuditTenant(pool, tenantId, { sink, ...(options.signer ? { signer: options.signer } : {}) });
      if (verified.violation_count > 0) violations.push({ tenant_id: tenantId, codes: [...new Set(verified.violations.map((v) => v.code))].sort() });
      missing.set(tenantId, await checkpointsMissingFromSink(pool, tenantId, sink));
    } catch (err) {
      errors.push({ tenant_id: tenantId, code: errorCode(err) });
    }
  }
  const missingCount = [...missing.values()].reduce((sum, records) => sum + records.length, 0);
  const summary = { tenants: listed.tenants.length, violations, errors, missing: missingCount, was_acknowledged: wasAcknowledged };
  if (!options.apply || errors.length > 0 || (violations.length > 0 && options.acceptViolations !== true)) return { ...summary, written: 0, acknowledged: wasAcknowledged };

  await sink.acknowledge();
  let written = 0;
  for (const [tenantId, records] of missing) {
    const accepted = violations.find((v) => v.tenant_id === tenantId);
    if (records.length === 0 && !accepted) continue;
    const count = await sink.append(records);
    written += count;
    await withTenantTransaction(pool, tenantId, (client) => writeAudit(client, { tenant_id: tenantId, person_id: options.personId ?? "system" }, {
      type: "security.audit_sink_acknowledged",
      reason: "audit_sink_acknowledged",
      payload: { checkpoints_written: count, ...(accepted ? { accepted_violation_codes: accepted.codes } : {}) }
    }));
  }
  return { ...summary, written, acknowledged: true };
}
