import type pg from "pg";
import {
  CONNECTION_ID_RE, connectorToolIds, type ConnectionReasonCode, type ConnectionSignalSink, type ConnectorCatalog
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { listAllTenantIds } from "../services/tenant-catalog.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { PgConnectionAuditSink, connectionColumns, parseConnectionRow, type ConnectionInvalidSink } from "./store.ts";
import type { ConnectionAuditSink, ConnectionInvalidationSink, ConnectionInvalidationTarget, InvalidationReport, InvalidationSinkOutcome } from "./types.ts";

/**
 * WP-MC6a (K5 pkt. 3, A6): cache-invalideringen når en tilkobling stoppes (`suspended`/`revoked`/`retired`). Cachene (identitets-/tokencache, OAuth-tokencache, connector-helsecache) lever i api- og worker-PROSESSENE; en admin-CLI i `migrate`-tjenesten
 * har ingen av dem. Derfor to deler:
 *  1. `ConnectionInvalidator`: kjører sinkene den har (i en prosess som faktisk har cacher) BUNDET i tid, og gir en `InvalidationReport` der en sink som feiler eller ikke svarer i tide gjør resultatet DELVIS (`complete: false`), aldri et stille «ok».
 *  2. `ConnectionInvalidationPoller`: den IDEMPOTENTE HENDELSESKØEN. Hver stopp er allerede en append-only rad i `service_connection_events` (skrevet i samme transaksjon som statusendringen); pollerne i api og worker leser nye begrensende hendelser (runtime-rollen: SELECT, RLS)
 *     og kjører sine sinker. Valgt fremfor et push-kall (ingen ny, autentisert admin-flate mot api; en sink er idempotent og en omstart har tomme cacher). Forsinkelsen er pollintervallet; selve HÅNDHEVELSEN er per kall i gatewayen og er umiddelbar.
 * Poller: overlappende vindu (en transaksjon som commiter sent mistes ikke) med dedupe på (tenant, hendelse); en sink som feiler prøves på nytt (opp til `maxAttempts` ganger), deretter revideres `connection.invalidation_partial` og et signal (synlig delvis). Maks `batch` hendelser per runde.
 */
export interface ConnectionInvalidatorOptions {
  /** Tak per sink (standard 2 s): en sink som henger er `timeout`, aldri en hengende revoke. */
  readonly sinkTimeoutMs?: number;
}

export const DEFAULT_INVALIDATION_SINK_TIMEOUT_MS = 2_000;

export class ConnectionInvalidator {
  private readonly sinkTimeoutMs: number;
  private readonly sinks: ConnectionInvalidationSink[] = [];

  constructor(sinks: readonly ConnectionInvalidationSink[] = [], options: ConnectionInvalidatorOptions = {}) {
    this.sinkTimeoutMs = options.sinkTimeoutMs ?? DEFAULT_INVALIDATION_SINK_TIMEOUT_MS;
    for (const sink of sinks) this.register(sink);
  }

  /** Legger til en sink (navnene er unike: en duplikat er en programmeringsfeil). */
  register(sink: ConnectionInvalidationSink): void {
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(sink.name)) throw new Error("invalidation_sink_name_invalid");
    if (this.sinks.some((s) => s.name === sink.name)) throw new Error("invalidation_sink_duplicate");
    this.sinks.push(sink);
  }

  get sinkNames(): readonly string[] {
    return this.sinks.map((s) => s.name);
  }

  /** Kjører ALLE sinker (en feil stopper aldri de andre) og rapporterer per sink. Kaster aldri. */
  async run(target: ConnectionInvalidationTarget): Promise<InvalidationReport> {
    const outcomes: InvalidationSinkOutcome[] = [];
    for (const sink of this.sinks) outcomes.push(await this.runOne(sink, target));
    return { sinks: outcomes, complete: outcomes.length > 0 && outcomes.every((o) => o.outcome === "ok") };
  }

  private async runOne(sink: ConnectionInvalidationSink, target: ConnectionInvalidationTarget): Promise<InvalidationSinkOutcome> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.sinkTimeoutMs);
      });
      const done = (async (): Promise<"ok"> => {
        await sink.invalidate(target);
        return "ok";
      })();
      done.catch(() => undefined); // et sent avslag etter tidsgrensen er allerede meldt som timeout
      const outcome = await Promise.race([done, timeout]);
      return { sink: sink.name, outcome };
    } catch {
      return { sink: sink.name, outcome: "failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ pollerne (hendelseskøen)

export interface ConnectionInvalidationPollerDeps {
  /** RUNTIME-pool (SELECT på registeret; revisjon). Aldri admin: pollerne kjører i api og worker. */
  readonly pool: pg.Pool;
  readonly invalidator: ConnectionInvalidator;
  readonly catalog: ConnectorCatalog;
  readonly signals: ConnectionSignalSink;
  readonly audit?: ConnectionAuditSink;
  readonly now?: () => Date;
  /** Prosessens eget navn i revisjonen (`api`/`worker`); kun et kort token. */
  readonly processName?: string;
  /** Melding om en rad som ikke lot seg tolke (kun id og art). */
  readonly onInvalid?: ConnectionInvalidSink;
  /** Tenant-katalogen; standard er `listAllTenantIds` (de RLS-trygge katalogfunksjonene). Tester kan sette en fast liste. */
  readonly listTenants?: () => Promise<readonly string[]>;
  readonly log?: (line: Record<string, unknown>) => void;
}

export interface ConnectionInvalidationPollerOptions {
  /** Pollintervall (standard 10 s). */
  readonly intervalMs?: number;
  /** Overlapp bakover i tid (standard 60 s): en transaksjon som commiter sent (opptil dette) mistes ikke. */
  readonly overlapMs?: number;
  /** Maks hendelser per tenant per runde (standard 100). */
  readonly batch?: number;
  /** Maks forsøk per hendelse og sink-sett før den meldes delvis (standard 3). */
  readonly maxAttempts?: number;
  /** Maks antall tenanter per runde (standard 200). */
  readonly tenantLimit?: number;
}

export interface PollRoundOutcome {
  readonly tenants: number;
  readonly events_seen: number;
  readonly invalidated: number;
  readonly retried: number;
  readonly partial: number;
  readonly failed: boolean;
}

interface PendingEvent {
  readonly key: string;
  readonly target: ConnectionInvalidationTarget;
  attempts: number;
}

const STOPPING_TYPES = ["suspended", "revoked", "retired"] as const;

export class ConnectionInvalidationPoller {
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly overlapMs: number;
  private readonly batch: number;
  private readonly maxAttempts: number;
  private readonly tenantLimit: number;
  private readonly audit: ConnectionAuditSink;
  /** Hendelser som er fullført (eller meldt delvis) i vinduet: `tenant|event_id` -> når. Begrenset av alder og antall. */
  private readonly done = new Map<string, number>();
  private readonly pending = new Map<string, PendingEvent>();
  private cursorMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;

  constructor(private readonly deps: ConnectionInvalidationPollerDeps, options: ConnectionInvalidationPollerOptions = {}) {
    this.now = deps.now ?? (() => new Date());
    this.intervalMs = options.intervalMs ?? 10_000;
    this.overlapMs = options.overlapMs ?? 60_000;
    this.batch = options.batch ?? 100;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.tenantLimit = options.tenantLimit ?? 200;
    this.audit = deps.audit ?? new PgConnectionAuditSink(deps.pool);
    // Cachene er tomme ved oppstart: hendelser eldre enn overlappet er irrelevante.
    this.cursorMs = this.now().getTime();
  }

  /** Starter den periodiske løkka (en runde om gangen; `unref` så den aldri holder prosessen i live). Idempotent. */
  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** En runde: les nye begrensende hendelser (alle tenanter), kjør sinkene, prøv ventende på nytt. Kaster aldri; en feil gir `failed: true`. Overlappende kall er en no-op (én runde om gangen). */
  async pollOnce(): Promise<PollRoundOutcome> {
    if (this.running) return { tenants: 0, events_seen: 0, invalidated: 0, retried: 0, partial: 0, failed: false };
    this.running = true;
    let tenants = 0;
    let seen = 0;
    let invalidated = 0;
    let retried = 0;
    let partial = 0;
    let failed = false;
    try {
      const nowMs = this.now().getTime();
      const sinceMs = this.cursorMs - this.overlapMs;
      let maxSeenMs = this.cursorMs;
      const list = this.deps.listTenants ?? (async () => listAllTenantIds(this.deps.pool, this.tenantLimit, { quiet: true }));
      const tenantIds = await list();
      tenants = tenantIds.length;
      for (const tenantId of tenantIds) {
        let events: Array<{ event_id: string; connection_id: string; to_status: string; reason_code: string; occurred_at: Date }>;
        try {
          events = await this.readEvents(tenantId, new Date(sinceMs));
        } catch {
          failed = true;
          continue;
        }
        for (const ev of events) {
          const key = `${tenantId}|${ev.event_id}`;
          maxSeenMs = Math.max(maxSeenMs, ev.occurred_at.getTime());
          if (this.done.has(key) || this.pending.has(key)) continue;
          seen += 1;
          const target = await this.targetOf(tenantId, ev);
          const outcome = await this.process({ key, target, attempts: 0 });
          if (outcome === "done") invalidated += 1;
          else if (outcome === "partial") partial += 1;
        }
      }
      for (const entry of [...this.pending.values()]) {
        retried += 1;
        const outcome = await this.process(entry);
        if (outcome === "done") invalidated += 1;
        else if (outcome === "partial") partial += 1;
      }
      this.cursorMs = Math.max(this.cursorMs, Math.min(maxSeenMs, nowMs + 5 * 60_000));
      this.prune(nowMs);
    } catch {
      failed = true;
    } finally {
      this.running = false;
    }
    return { tenants, events_seen: seen, invalidated, retried, partial, failed };
  }

  private async readEvents(tenantId: string, since: Date): Promise<Array<{ event_id: string; connection_id: string; to_status: string; reason_code: string; occurred_at: Date }>> {
    return withTenantTransaction(this.deps.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT event_id, connection_id, to_status, reason_code, occurred_at FROM service_connection_events
          WHERE tenant_id = $1 AND occurred_at > $2 AND event_type = ANY($3::text[]) AND from_status IS DISTINCT FROM to_status ORDER BY occurred_at, event_id LIMIT $4`,
        [tenantId, since.toISOString(), [...STOPPING_TYPES], this.batch]
      );
      return (res.rows as Array<Record<string, unknown>>).map((r) => ({
        event_id: String(r["event_id"]), connection_id: String(r["connection_id"]), to_status: String(r["to_status"]), reason_code: String(r["reason_code"]), occurred_at: new Date(r["occurred_at"] as string)
      }));
    });
  }

  /** Målet for sinkene. Lar raden seg ikke tolke, er `connector_id` `null` (sinkene invaliderer da bredere, aldri smalere). */
  private async targetOf(tenantId: string, ev: { connection_id: string; to_status: string; reason_code: string }): Promise<ConnectionInvalidationTarget> {
    const toStatus = ev.to_status === "suspended" || ev.to_status === "revoked" || ev.to_status === "retired" ? ev.to_status : "revoked";
    const base = { tenant_id: tenantId, connection_id: ev.connection_id, to_status: toStatus, reason: ev.reason_code as ConnectionReasonCode } as const;
    if (!CONNECTION_ID_RE.test(ev.connection_id)) return { ...base, environment: null, connector_id: null, mode: null, tool_ids: [], secret_ref_id: null };
    try {
      const row = await withTenantTransaction(this.deps.pool, tenantId, async (client) => {
        const res = await client.query(`SELECT ${connectionColumns("c")} FROM service_connections c WHERE c.tenant_id = $1 AND c.connection_id = $2`, [tenantId, ev.connection_id]);
        const raw = res.rows[0] as Record<string, unknown> | undefined;
        return raw === undefined ? null : parseConnectionRow(raw, this.deps.onInvalid);
      });
      if (row === null) return { ...base, environment: null, connector_id: null, mode: null, tool_ids: [], secret_ref_id: null };
      return { ...base, environment: row.environment, connector_id: row.connector_id, mode: row.mode, tool_ids: [...connectorToolIds(this.deps.catalog, row.connector_id)], secret_ref_id: row.secret_ref_id };
    } catch {
      return { ...base, environment: null, connector_id: null, mode: null, tool_ids: [], secret_ref_id: null };
    }
  }

  private async process(entry: PendingEvent): Promise<"done" | "retry" | "partial"> {
    entry.attempts += 1;
    const report = await this.deps.invalidator.run(entry.target);
    if (report.complete || report.sinks.length === 0) {
      // Ingen sinker i denne prosessen = ingenting å invalidere her (ikke en feil): fullført uten merknad. Alle ok = fullført.
      this.pending.delete(entry.key);
      this.done.set(entry.key, this.now().getTime());
      if (report.sinks.length > 0) await this.record(entry.target, "connection.invalidation_done", report, entry.attempts);
      return "done";
    }
    if (entry.attempts < this.maxAttempts) {
      this.pending.set(entry.key, entry);
      return "retry";
    }
    // Delvis etter maks forsøk: SYNLIG (revisjon + signal), aldri et stille «ok».
    this.pending.delete(entry.key);
    this.done.set(entry.key, this.now().getTime());
    await this.record(entry.target, "connection.invalidation_partial", report, entry.attempts);
    try {
      await this.deps.signals.emit({
        kind: "invalidation_partial", tenant_id: entry.target.tenant_id, at_ms: this.now().getTime(), code: "sink_failed", connection_id: entry.target.connection_id,
        ...(entry.target.connector_id !== null ? { connector_id: entry.target.connector_id } : {}), ...(entry.target.environment !== null ? { environment: entry.target.environment } : {})
      });
    } catch {
      // et signal kan aldri endre noe
    }
    this.deps.log?.({ msg: "connection_invalidation_partial", connection_id: entry.target.connection_id, sinks: report.sinks });
    return "partial";
  }

  private async record(target: ConnectionInvalidationTarget, type: "connection.invalidation_done" | "connection.invalidation_partial", report: InvalidationReport, attempts: number): Promise<void> {
    try {
      await this.audit.record({ tenant_id: target.tenant_id, person_id: "system" }, {
        type, decision: type === "connection.invalidation_done" ? "ALLOW" : "DENY", reason: type === "connection.invalidation_done" ? "invalidated" : "sink_failed",
        payload: {
          connection_id: target.connection_id, to_status: target.to_status, reason_code: target.reason, attempts, sinks: report.sinks.map((s) => ({ sink: s.sink, outcome: s.outcome })),
          ...(this.deps.processName !== undefined ? { process: this.deps.processName } : {})
        }
      });
    } catch {
      // revisjonen er best effort
    }
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.overlapMs * 2;
    for (const [key, at] of this.done) if (at < cutoff) this.done.delete(key);
    while (this.done.size > 5000) {
      const oldest = this.done.keys().next();
      if (oldest.done === true) break;
      this.done.delete(oldest.value);
    }
  }
}

/** Skriver en revisjonsrad inne i en eksisterende transaksjon (brukes av registeret for invalideringsrapporten). */
export async function auditInvalidationOnClient(client: pg.PoolClient, target: ConnectionInvalidationTarget, report: InvalidationReport, actorPerson: string): Promise<void> {
  await writeAudit(client, { tenant_id: target.tenant_id, person_id: actorPerson }, {
    type: report.complete ? "connection.invalidation_done" : "connection.invalidation_partial", decision: report.complete ? "ALLOW" : "DENY", reason: report.complete ? "invalidated" : "sink_failed",
    payload: { connection_id: target.connection_id, to_status: target.to_status, reason_code: target.reason, sinks: report.sinks.map((s) => ({ sink: s.sink, outcome: s.outcome })) }
  });
}
