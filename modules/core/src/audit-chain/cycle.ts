import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { listAllTenantIds } from "../services/tenant-catalog.ts";
import { createCheckpoints, syncCheckpointsToSink } from "./checkpoints.ts";
import type { CheckpointSigner, CheckpointSink } from "./types.ts";
import { verifyAuditTenant, type AuditViolation, type AuditWarning } from "./verify.ts";

/**
 * WP-MC13b (TA2): én runde over alle tenanter: (full runde) verifiser hele kjeden, så lag sjekkpunkter og tøm til sinken. En tenant med funn får verken nytt sjekkpunkt eller nye sinkposter i samme runde. Funn og feil
 * bærer kun koder og tall (aldri databasetekst). En feil for én tenant stopper ikke de andre.
 */
export interface AuditCycleOptions {
  readonly full: boolean;
  readonly sink?: CheckpointSink;
  readonly signer?: CheckpointSigner;
  readonly maxTenants?: number;
}

export interface TenantViolations {
  readonly tenant_id: string;
  readonly violations: readonly AuditViolation[];
  readonly violation_count: number;
}

export interface AuditCycleResult {
  readonly full: boolean;
  readonly tenants: number;
  /** Tenantlisten traff taket (noen tenanter kan være utelatt). */
  readonly truncated: boolean;
  readonly checked_rows: number;
  readonly checkpoints_created: number;
  readonly findings: readonly TenantViolations[];
  readonly warnings: readonly (AuditWarning & { readonly tenant_id: string })[];
  /** Tenanter som ikke kunne behandles: kun feilkode/feilnavn. `tenant_id` null = tenantlisten. */
  readonly errors: readonly { readonly tenant_id: string | null; readonly code: string }[];
}

export const MAX_CYCLE_TENANTS = 1000;

export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  const name = (err as { name?: unknown })?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : "unknown_error";
}

export async function runAuditChainCycle(pool: pg.Pool, options: AuditCycleOptions): Promise<AuditCycleResult> {
  const max = options.maxTenants ?? MAX_CYCLE_TENANTS;
  const errors: { tenant_id: string | null; code: string }[] = [];
  let catalog: string[] = [];
  try {
    catalog = await listAllTenantIds(pool, max, { quiet: true });
  } catch (err) {
    errors.push({ tenant_id: null, code: errorCode(err) });
  }
  const tenants = [...catalog];
  if (options.sink) {
    try {
      for (const scope of await options.sink.scopes()) if (!tenants.includes(scope.tenant_id)) tenants.push(scope.tenant_id);
    } catch (err) {
      errors.push({ tenant_id: null, code: errorCode(err) });
    }
  }
  const findings: TenantViolations[] = [];
  const warnings: (AuditWarning & { tenant_id: string })[] = [];
  let checkedRows = 0;
  let created = 0;
  for (const tenantId of tenants) {
    try {
      let broken = false;
      if (options.full) {
        const verified = await verifyAuditTenant(pool, tenantId, { ...(options.sink ? { sink: options.sink } : {}), ...(options.signer ? { signer: options.signer } : {}) });
        checkedRows += verified.checked;
        for (const warning of verified.warnings) warnings.push({ tenant_id: tenantId, ...warning });
        if (verified.violation_count > 0) {
          broken = true;
          findings.push({ tenant_id: tenantId, violations: verified.violations, violation_count: verified.violation_count });
        }
      }
      if (broken) continue;
      const made = await createCheckpoints(pool, tenantId, options.signer ? { signer: options.signer } : {});
      created += made.created.length;
      if (made.violations.length > 0) findings.push({ tenant_id: tenantId, violations: made.violations, violation_count: made.violations.length });
      else if (options.sink) await syncCheckpointsToSink(pool, tenantId, options.sink);
    } catch (err) {
      errors.push({ tenant_id: tenantId, code: errorCode(err) });
    }
  }
  return { full: options.full, tenants: tenants.length, truncated: catalog.length >= max, checked_rows: checkedRows, checkpoints_created: created, findings, warnings, errors };
}

/** Skriver et avvik som en sikkerhetsrevisjonsrad i den berørte tenanten (koder, sekvens og revisjons-ID, aldri innhold). Raden kjedes selv. */
export async function recordAuditViolation(pool: pg.Pool, finding: TenantViolations): Promise<void> {
  await withTenantTransaction(pool, finding.tenant_id, (client) => writeAudit(client, { tenant_id: finding.tenant_id, person_id: "system" }, {
    type: "security.audit_chain_violation",
    decision: "DENY",
    reason: "audit_chain_violation",
    payload: { violation_count: finding.violation_count, violations: finding.violations.slice(0, 5) }
  }));
}
