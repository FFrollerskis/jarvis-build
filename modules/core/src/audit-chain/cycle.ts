import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { listAuditTenantIds } from "../services/tenant-catalog.ts";
import { createCheckpoints } from "./checkpoints.ts";
import type { CheckpointSigner, CheckpointSink } from "./types.ts";
import { verifyAuditTenant, type AuditViolation, type AuditWarning } from "./verify.ts";

/**
 * WP-MC13b (TA2): én runde over alle tenanter: (full runde) verifiser hele kjeden, så lag sjekkpunkter og skriv de NYE til en kvittert sink. En tenant med brudd i den fulle runden får verken nytt sjekkpunkt eller nye
 * sinkposter. Funn og feil bærer kun koder og tall (aldri databasetekst). En feil for én tenant stopper ikke de andre. En ukvittert (ny eller tapt) sink får ingenting skrevet og varsles.
 */
export interface AuditCycleOptions {
  readonly full: boolean;
  readonly sink?: CheckpointSink;
  readonly signer?: CheckpointSigner;
  /** Tak på antall tenanter i én runde (vern mot løpsk vekst); truffet tak gir `truncated`. */
  readonly maxTenants?: number;
  readonly pageSize?: number;
}

export interface TenantViolations {
  readonly tenant_id: string;
  readonly violations: readonly AuditViolation[];
  readonly violation_count: number;
}

export interface AuditCycleResult {
  readonly full: boolean;
  readonly tenants: number;
  /** Tenantlisten traff taket: noen tenanter er IKKE behandlet. */
  readonly truncated: boolean;
  readonly checked_rows: number;
  readonly checkpoints_created: number;
  /** Tenanter der hele kjeden ble verifisert i denne runden (kun full runde). */
  readonly verified: readonly string[];
  readonly findings: readonly TenantViolations[];
  /** `tenant_id` null = gjelder runden (sinken), ikke en tenant. */
  readonly warnings: readonly (AuditWarning & { readonly tenant_id: string | null })[];
  /** Tenanter som ikke kunne behandles: kun feilkode/feilnavn. `tenant_id` null = tenantlisten eller sinken. */
  readonly errors: readonly { readonly tenant_id: string | null; readonly code: string }[];
}

export const MAX_CYCLE_TENANTS = 100_000;
const TENANT_PAGE = 500;

export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  const name = (err as { name?: unknown })?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : "unknown_error";
}

export interface AuditTenants {
  readonly tenants: readonly string[];
  readonly truncated: boolean;
  /** Poster i sinken med et navn Jarvis ikke kan ha skrevet. */
  readonly rejected: number;
  readonly errors: readonly { tenant_id: null; code: string }[];
}

/** Alle tenant-id-er (databasen, sidedelt, pluss sinkens), opptil taket. */
export async function enumerateAuditTenants(pool: pg.Pool, sink: CheckpointSink | undefined, options: { maxTenants?: number; pageSize?: number } = {}): Promise<AuditTenants> {
  const max = options.maxTenants ?? MAX_CYCLE_TENANTS;
  const pageSize = Math.min(Math.max(options.pageSize ?? TENANT_PAGE, 1), 1000);
  const seen = new Set<string>();
  const errors: { tenant_id: null; code: string }[] = [];
  let truncated = false;
  let rejected = 0;
  const add = (tenantId: string): void => {
    if (seen.has(tenantId)) return;
    if (seen.size >= max) truncated = true;
    else seen.add(tenantId);
  };
  try {
    let after: string | null = null;
    for (;;) {
      const page: string[] = await listAuditTenantIds(pool, after, pageSize);
      page.forEach(add);
      if (truncated || page.length < pageSize) break;
      after = page[page.length - 1]!;
    }
  } catch (err) {
    errors.push({ tenant_id: null, code: errorCode(err) });
  }
  if (sink) {
    try {
      const found = await sink.scopes();
      rejected = found.rejected;
      for (const scope of found.scopes) add(scope.tenant_id);
    } catch (err) {
      errors.push({ tenant_id: null, code: errorCode(err) });
    }
  }
  return { tenants: [...seen], truncated, rejected, errors };
}

export async function runAuditChainCycle(pool: pg.Pool, options: AuditCycleOptions): Promise<AuditCycleResult> {
  const listed = await enumerateAuditTenants(pool, options.sink, options);
  const errors: { tenant_id: string | null; code: string }[] = [...listed.errors];
  const findings: TenantViolations[] = [];
  const warnings: (AuditWarning & { tenant_id: string | null })[] = [];
  const verifiedTenants: string[] = [];
  let checkpointSink: Pick<CheckpointSink, "append"> | undefined;
  if (options.sink) {
    const sink = options.sink;
    try {
      if (!(await sink.isAcknowledged())) warnings.push({ tenant_id: null, code: "sink_unacknowledged", domain: null });
      // Kvitteringen spørres ved HVER tilføying, ikke én gang pr. runde: et sjekkpunkt lagret mens eieren kvitterer skrives da enten her eller av kvitteringens etterfylling.
      checkpointSink = { append: async (records) => ((await sink.isAcknowledged()) ? sink.append(records) : 0) };
    } catch (err) {
      errors.push({ tenant_id: null, code: errorCode(err) });
    }
    if (listed.rejected > 0) warnings.push({ tenant_id: null, code: "sink_unreadable", domain: null });
  }
  let checkedRows = 0;
  let created = 0;
  for (const tenantId of listed.tenants) {
    try {
      if (options.full) {
        const verified = await verifyAuditTenant(pool, tenantId, { ...(options.sink ? { sink: options.sink } : {}), ...(options.signer ? { signer: options.signer } : {}) });
        verifiedTenants.push(tenantId);
        checkedRows += verified.checked;
        for (const warning of verified.warnings) warnings.push({ tenant_id: tenantId, ...warning });
        if (verified.violation_count > 0) {
          findings.push({ tenant_id: tenantId, violations: verified.violations, violation_count: verified.violation_count });
          continue;
        }
      }
      const made = await createCheckpoints(pool, tenantId, { ...(options.signer ? { signer: options.signer } : {}), ...(checkpointSink ? { sink: checkpointSink } : {}) });
      created += made.created.length;
      if (made.violations.length > 0) findings.push({ tenant_id: tenantId, violations: made.violations, violation_count: made.violations.length });
    } catch (err) {
      errors.push({ tenant_id: tenantId, code: errorCode(err) });
    }
  }
  return { full: options.full, tenants: listed.tenants.length, truncated: listed.truncated, checked_rows: checkedRows, checkpoints_created: created, verified: verifiedTenants, findings, warnings, errors };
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
