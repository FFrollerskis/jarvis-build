import pg from "pg";

/**
 * WP-MC8b fiksrunde 1 (F1): hjelpere for STANDARDKOBLINGEN. En tjeneste bygget UTEN `guard`-valget (slik `apps/api/src/main.ts` og `worker-main.ts` bygger dem) skal selv skrive revisjonsraden
 * `retrieval_isolation_violation` når RLS er omgått. Rapporteringen er best-effort og uten `await` i kallet, så testene poller revisjonstabellen (som superuser) til radene er der og har satt seg.
 */
export interface ViolationRow {
  decision: string;
  reason: string;
  person_id: string;
  payload: Record<string, unknown>;
}

export async function violationRowCount(admin: pg.Pool, tenant: string): Promise<number> {
  const res = await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [tenant]);
  return (res.rows[0] as { n: number }).n;
}

/** Venter til minst `atLeast` nye rader finnes i `tenant` sin strøm og tallet er uendret i `settleMs`; gir de nye radene (eldste først). Kaster ved tidsavbrudd (testen skal da feile, ikke henge). */
export async function waitForViolationRows(admin: pg.Pool, tenant: string, before: number, atLeast = 1, options: { timeoutMs?: number; settleMs?: number } = {}): Promise<ViolationRow[]> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const settleMs = options.settleMs ?? 400;
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let stableSince = Date.now();
  for (;;) {
    const now = await violationRowCount(admin, tenant);
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    }
    if (now - before >= atLeast && Date.now() - stableSince >= settleMs) break;
    if (Date.now() > deadline) throw new Error(`ingen retrieval_isolation_violation-rad i ${tenant} sin strøm innen ${timeoutMs} ms (nye: ${now - before}, ventet minst ${atLeast})`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const rows = await admin.query(
    "SELECT decision, reason, person_id, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1 ORDER BY audit_id OFFSET $2",
    [tenant, before]
  );
  return rows.rows as ViolationRow[];
}

/** Superuser-pool (RLS omgått = feilkonfigurert rolle). Kalleren avslutter den. */
export function superuserPool(port: number, database: string, user: string, password: string): pg.Pool {
  const pool = new pg.Pool({ host: "127.0.0.1", port, database, user, password });
  pool.on("error", () => undefined);
  return pool;
}
