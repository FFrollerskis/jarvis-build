import type pg from "pg";
import { JobContractSchema, type JobContract, type JsonValue } from "@jarvis/contracts";
import { scanForSecrets, withTenantTransaction } from "@jarvis/core";
import type { ClaimedTask, TaskView, WorkflowAdapter } from "./workflow-adapter.ts";

/** D-446: høyeste ventetid mellom to forsøk, uansett hva kontrakten ber om (en feilkonfigurert `backoff_seconds` skal ikke parkere en jobb i dager). */
const MAX_RETRY_BACKOFF_SECONDS = 3600;

/** D-446: `backoff_seconds * 2^(forsøk - 1)`, begrenset til en time. 0 (eller ugyldig) = ingen ventetid, som før. */
export function retryBackoffSeconds(attempts: number, backoffSeconds: number): number {
  if (!Number.isFinite(backoffSeconds) || backoffSeconds <= 0) return 0;
  return Math.min(MAX_RETRY_BACKOFF_SECONDS, Math.round(backoffSeconds * 2 ** Math.max(0, attempts - 1)));
}

/** WP-DX1b: statusene en jobb aldri går ut av. Kroken kalles kun når en overgang til en av dem faktisk traff en rad (et nytt forsøk er ikke terminalt). */
export type TerminalStatus = "completed" | "failed" | "cancelled";

export interface TerminalTransition {
  readonly tenantId: string;
  readonly taskId: string;
  readonly status: TerminalStatus;
}

export interface TaskQueueHooks {
  /**
   * Kalles i SAMME transaksjon som overgangen (tenant-konteksten er satt), rett etter UPDATE-en. En feil eller et tidsavbrudd her stopper eller feiler ALDRI overgangen: kroken rulles tilbake til sitt
   * eget savepoint og en lukket kode logges. Kroken starter eller avslutter aldri transaksjoner selv.
   */
  onTerminal(client: pg.PoolClient, transition: TerminalTransition): Promise<void>;
}

/** WP-DX1b: kroken får aldri holde jobbens rad lås lenge. Settes inne i savepointet og varer ut transaksjonen (kun COMMIT følger). */
const HOOK_STATEMENT_TIMEOUT = "5s";
const HOOK_LOCK_TIMEOUT = "2s";
const HOOK_SAVEPOINT = "dx1b_terminal_hook";

/** Kun SQLSTATE (fem tegn) logges: feilteksten til en krok eller driver kan bære innhold. */
const sqlState = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
};

export class PgTaskQueue implements WorkflowAdapter {
  constructor(
    private readonly pool: pg.Pool,
    private readonly hooks?: TaskQueueHooks
  ) {}

  private async runTerminalHook(client: pg.PoolClient, tenantId: string, taskId: string, status: TerminalStatus): Promise<void> {
    const hooks = this.hooks;
    if (hooks === undefined) return;
    await client.query(`SAVEPOINT ${HOOK_SAVEPOINT}`);
    try {
      await client.query(`SET LOCAL statement_timeout = '${HOOK_STATEMENT_TIMEOUT}'`);
      await client.query(`SET LOCAL lock_timeout = '${HOOK_LOCK_TIMEOUT}'`);
      await hooks.onTerminal(client, { tenantId, taskId, status });
    } catch (error) {
      // En brutt transaksjon skal aldri skjules: kan ikke savepointet rulles tilbake, forplantes feilen.
      await client.query(`ROLLBACK TO SAVEPOINT ${HOOK_SAVEPOINT}`);
      console.error(JSON.stringify({ msg: "task_terminal_hook_failed", task_id: taskId, status, code: sqlState(error) }));
    }
    await client.query(`RELEASE SAVEPOINT ${HOOK_SAVEPOINT}`);
  }

  async enqueue(tenantId: string, contract: JobContract): Promise<void> {
    const job = JobContractSchema.parse(contract);
    await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, contract)
         VALUES ($1, $2, $3, $4, $5)`,
        [job.task_id, tenantId, job.owner_person_id, job.goal, JSON.stringify(job)]
      )
    );
  }

  async claimNext(workerId: string, leaseSeconds: number, agentProfiles: string[]): Promise<ClaimedTask | null> {
    const result = await this.pool.query(
      "SELECT task_id, tenant_id, contract, attempts, checkpoint FROM claim_next_task($1, $2, $3)",
      [workerId, leaseSeconds, agentProfiles]
    );
    return (result.rows[0] as ClaimedTask | undefined) ?? null;
  }

  async saveCheckpoint(tenantId: string, taskId: string, workerId: string, checkpoint: Record<string, JsonValue>): Promise<boolean> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `UPDATE tasks SET checkpoint = $3 WHERE task_id = $1 AND worker_id = $2 AND status = 'running'`,
        [taskId, workerId, JSON.stringify(checkpoint)]
      )
    );
    return (result.rowCount ?? 0) > 0;
  }

  async complete(tenantId: string, taskId: string, workerId: string, result: Record<string, unknown>): Promise<boolean> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const updated = await client.query(
        `UPDATE tasks SET status = 'completed', finished_at = now(), result = $3, lease_expires_at = NULL
         WHERE task_id = $1 AND worker_id = $2 AND status = 'running'`,
        [taskId, workerId, JSON.stringify(result)]
      );
      const hit = (updated.rowCount ?? 0) > 0;
      if (hit) await this.runTerminalHook(client, tenantId, taskId, "completed");
      return hit;
    });
  }

  async fail(tenantId: string, taskId: string, workerId: string, error: string): Promise<"created" | "failed" | "stale"> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const row = await client.query(
        `SELECT attempts, contract->'retry_policy'->>'max_attempts' AS max_attempts,
                contract->'retry_policy'->>'backoff_seconds' AS backoff_seconds
         FROM tasks WHERE task_id = $1 AND worker_id = $2 AND status = 'running' FOR UPDATE`,
        [taskId, workerId]
      );
      const info = row.rows[0] as { attempts: number; max_attempts: string; backoff_seconds: string | null } | undefined;
      if (!info) {
        return "stale";
      }
      const retry = info.attempts < Number(info.max_attempts);
      // D-446: et nytt forsøk venter `backoff_seconds` (eksponentielt) - ellers tok drain-løkken jobben igjen med en gang og brukte opp alle forsøkene på sekunder.
      const backoff = retry ? retryBackoffSeconds(info.attempts, Number(info.backoff_seconds ?? 0)) : 0;
      await client.query(
        `UPDATE tasks SET status = $2, last_error = $3, worker_id = NULL, lease_expires_at = NULL,
                finished_at = CASE WHEN $2 = 'failed' THEN now() ELSE NULL END,
                not_before = CASE WHEN $2 = 'created' AND $4::int > 0 THEN now() + make_interval(secs => $4::int) ELSE NULL END
         WHERE task_id = $1`,
        [taskId, retry ? "created" : "failed", scanForSecrets(error).text, backoff] // skriveren redigerer selv: en annen WorkflowAdapter-kaller kan sende rå feiltekst (fiks-runde 1, review B L2)
      );
      if (!retry) await this.runTerminalHook(client, tenantId, taskId, "failed");
      return retry ? "created" : "failed";
    });
  }

  async renewLease(tenantId: string, taskId: string, workerId: string, leaseSeconds: number): Promise<boolean> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `UPDATE tasks SET lease_expires_at = now() + make_interval(secs => $3)
         WHERE task_id = $1 AND worker_id = $2 AND status = 'running'`,
        [taskId, workerId, leaseSeconds]
      )
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markCancelled(tenantId: string, taskId: string, workerId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query(
        `UPDATE tasks SET status = 'cancelled', finished_at = now(), lease_expires_at = NULL
         WHERE task_id = $1 AND worker_id = $2 AND status = 'running'`,
        [taskId, workerId]
      );
      const hit = (result.rowCount ?? 0) > 0;
      if (hit) await this.runTerminalHook(client, tenantId, taskId, "cancelled");
      return hit;
    });
  }

  async get(tenantId: string, taskId: string, ownerPersonId?: string): Promise<TaskView | null> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `SELECT task_id, goal, status, result, cancel_requested, attempts, last_error
         FROM tasks WHERE task_id = $1 AND ($2::text IS NULL OR owner_person_id = $2)`,
        [taskId, ownerPersonId ?? null]
      )
    );
    return (result.rows[0] as TaskView | undefined) ?? null;
  }

  async ownerOf(tenantId: string, taskId: string): Promise<string | null> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query("SELECT owner_person_id FROM tasks WHERE task_id = $1", [taskId])
    );
    const owner = (result.rows[0] as { owner_person_id?: unknown } | undefined)?.owner_person_id;
    return typeof owner === "string" ? owner : null;
  }

  async requestCancel(tenantId: string, taskId: string, ownerPersonId?: string): Promise<"cancelled" | "requested" | "not_cancellable"> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const direct = await client.query(
        `UPDATE tasks SET status = 'cancelled', finished_at = now()
         WHERE task_id = $1 AND status = 'created' AND ($2::text IS NULL OR owner_person_id = $2)`,
        [taskId, ownerPersonId ?? null]
      );
      if ((direct.rowCount ?? 0) > 0) {
        await this.runTerminalHook(client, tenantId, taskId, "cancelled");
        return "cancelled";
      }
      const flagged = await client.query(
        `UPDATE tasks SET cancel_requested = true WHERE task_id = $1 AND status = 'running' AND ($2::text IS NULL OR owner_person_id = $2)`,
        [taskId, ownerPersonId ?? null]
      );
      return (flagged.rowCount ?? 0) > 0 ? "requested" : "not_cancellable";
    });
  }

  async isCancelRequested(tenantId: string, taskId: string): Promise<boolean> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query("SELECT cancel_requested FROM tasks WHERE task_id = $1", [taskId])
    );
    return Boolean((result.rows[0] as { cancel_requested: boolean } | undefined)?.cancel_requested);
  }
}
