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
 * Poller: overlappende vindu (en transaksjon som commiter sent mistes ikke) med dedupe på (tenant, hendelse); en sink som feiler prøves på nytt (opp til `maxAttempts` ganger), deretter revideres `connection.invalidation_partial` og et signal (synlig delvis). Hver tenant leses side for side
 * (nøkkelsidering) opp til et sidetak per runde (`backlog` i utfallet når taket nås); vinduet følger klokken, så en stille tenant aldri får sin siste hendelse kjørt om igjen.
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
  /** Sidestørrelse per spørring (standard 100): en tenant leses side for side (nøkkelsidering på tid og hendelses-id) opp til `MAX_POLL_PAGES_PER_TENANT` sider per runde. */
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
  /** Tenanter der sidetaket ble nådd (det kan finnes flere hendelser enn de som ble lest; neste runde fortsetter, aldri et stille tap). */
  readonly backlog: number;
  readonly failed: boolean;
}

interface PendingEvent {
  readonly key: string;
  readonly target: ConnectionInvalidationTarget;
  attempts: number;
}

interface StoppingEvent {
  readonly event_id: string;
  readonly connection_id: string;
  readonly to_status: string;
  readonly reason_code: string;
  readonly occurred_at: Date;
  /** Tidspunktet med full presisjon (mikrosekunder) som tekst: nøkkelen for neste side (en JS-dato har kun millisekunder). */
  readonly occurred_key: string;
}

const STOPPING_TYPES = ["suspended", "revoked", "retired"] as const;

/** Maks sider per tenant per runde (taket gjør én runde bundet; 100 sider á `batch` = 10 000 hendelser med standardinnstilling). */
export const MAX_POLL_PAGES_PER_TENANT = 100;
/** Hvor langt bak vinduet får bli stående når en tenant ikke lar seg lese (så et vedvarende avbrudd aldri lar vinduet vokse uten grense). */
export const POLL_FAILURE_LAG_CAP_MS = 10 * 60_000;
/** Maks antall huskede, ferdige hendelser (dedupe). */
const DONE_MAX = 20_000;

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
  /** Tenanter som nådde sidetaket: hvor neste runde fortsetter (nøkkelen til siste leste hendelse). */
  private readonly resume = new Map<string, { at: string; id: string }>();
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
    if (this.running) return { tenants: 0, events_seen: 0, invalidated: 0, retried: 0, partial: 0, backlog: 0, failed: false };
    this.running = true;
    let tenants = 0;
    let seen = 0;
    let invalidated = 0;
    let retried = 0;
    let partial = 0;
    let backlog = 0;
    let failed = false;
    try {
      const nowMs = this.now().getTime();
      const sinceMs = this.cursorMs - this.overlapMs;
      let maxSeenMs = this.cursorMs;
      // Gjenforsøk gjelder hendelser som feilet i en TIDLIGERE runde (ett pollintervall mellom forsøkene): en hendelse som feiler nå prøves ikke på nytt i samme runde.
      const earlierPending = [...this.pending.values()];
      const list = this.deps.listTenants ?? (async () => listAllTenantIds(this.deps.pool, this.tenantLimit, { quiet: true }));
      const tenantIds = await list();
      tenants = tenantIds.length;
      for (const tenantId of tenantIds) {
        // Nøkkelsidering (tid + hendelses-id): hver side starter etter den forrige, så en tenant med mer enn én side hendelser aldri leser de samme første hendelsene om og om igjen (sultet de siste). En tenant som nådde sidetaket
        // i forrige runde fortsetter der den slapp (ikke fra vinduets start, som ville brukt hele taket på ferdige hendelser igjen).
        const resumed = this.resume.get(tenantId);
        let afterAt = resumed?.at ?? new Date(sinceMs).toISOString();
        let afterId = resumed?.id ?? "";
        let drained = false;
        for (let page = 0; page < MAX_POLL_PAGES_PER_TENANT; page += 1) {
          let events: StoppingEvent[];
          try {
            events = await this.readEvents(tenantId, afterAt, afterId);
          } catch {
            failed = true;
            drained = true; // en lesefeil er ikke et sidetak: den meldes som `failed`
            break;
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
          if (events.length < this.batch) {
            drained = true;
            break;
          }
          const last = events[events.length - 1] as StoppingEvent;
          afterAt = last.occurred_key;
          afterId = last.event_id;
        }
        if (drained) this.resume.delete(tenantId);
        else {
          backlog += 1;
          this.resume.set(tenantId, { at: afterAt, id: afterId });
          this.deps.log?.({ msg: "connection_invalidation_backlog", pages: MAX_POLL_PAGES_PER_TENANT, batch: this.batch });
        }
      }
      for (const entry of earlierPending) {
        if (!this.pending.has(entry.key)) continue;
        retried += 1;
        const outcome = await this.process(entry);
        if (outcome === "done") invalidated += 1;
        else if (outcome === "partial") partial += 1;
      }
      // Vinduet flytter seg fremover med klokken (aldri bare med hendelser: en stille tenant ville ellers lest og kjørt sin siste hendelse om igjen hvert annet minutt). En lesefeil holder det igjen, men høyst `POLL_FAILURE_LAG_CAP_MS`.
      const candidate = Math.max(maxSeenMs, nowMs - this.overlapMs);
      const bound = failed ? nowMs - POLL_FAILURE_LAG_CAP_MS : nowMs + 5 * 60_000;
      this.cursorMs = Math.max(this.cursorMs, Math.min(candidate, bound));
      this.prune(nowMs);
    } catch {
      failed = true;
    } finally {
      this.running = false;
    }
    return { tenants, events_seen: seen, invalidated, retried, partial, backlog, failed };
  }

  private async readEvents(tenantId: string, afterAt: string, afterId: string): Promise<StoppingEvent[]> {
    return withTenantTransaction(this.deps.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT event_id, connection_id, to_status, reason_code, occurred_at, occurred_at::text AS occurred_key FROM service_connection_events
          WHERE tenant_id = $1 AND (occurred_at, event_id) > ($2::timestamptz, $3::text) AND event_type = ANY($4::text[]) AND from_status IS DISTINCT FROM to_status
          ORDER BY occurred_at, event_id LIMIT $5`,
        [tenantId, afterAt, afterId, [...STOPPING_TYPES], this.batch]
      );
      return (res.rows as Array<Record<string, unknown>>).map((r) => ({
        event_id: String(r["event_id"]), connection_id: String(r["connection_id"]), to_status: String(r["to_status"]), reason_code: String(r["reason_code"]), occurred_at: new Date(r["occurred_at"] as string), occurred_key: String(r["occurred_key"])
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

  /** Ferdige hendelser huskes lenger enn vinduet er bredt (to overlapp + et intervall), så en hendelse aldri kjøres om igjen mens den fortsatt står i vinduet. */
  private prune(nowMs: number): void {
    const cutoff = nowMs - this.overlapMs * 3;
    for (const [key, at] of this.done) if (at < cutoff) this.done.delete(key);
    while (this.done.size > DONE_MAX) {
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
