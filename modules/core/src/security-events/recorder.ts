import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_EVENT_RESERVED_ACTIONS, SecurityEventSchema, maxSecurityRisk,
  type MinimumResponseIntent, type SecurityActor, type SecurityAlert, type SecurityAlertReasonCode, type SecurityAlertState, type SecurityEvent, type SecurityEventAction, type SecurityEventScope, type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { listAllTenantIds } from "../services/tenant-catalog.ts";
import {
  acknowledgeSecurityAlert, listPendingSecurityAlertNotifications, markSecurityAlertNotified, markSecurityAlertNotifyFailed, resolveSecurityAlert, storedAlertScope, toSecurityAlert, upsertSecurityAlert,
  type AlertUpsertOutcome, type StoredSecurityAlert
} from "./alerts.ts";
import type { AlertDeliveryResult, AlertSink, SecurityAlertNotification } from "./alert-sink.ts";
import { decideSecurityFlood, resolveSecurityFloodConfig, securityFloodHardCap, securityFloodMarkerId, type SecurityFloodConfig } from "./flood.ts";
import {
  SECURITY_RULES, SECURITY_RULE_FUTURE_SKEW_MS, SECURITY_RULE_MAX_EVENTS, SECURITY_ZERO_EVENT_ID, evaluateSecurityRules, resolveSecurityRuleConfig, securityScopeKey,
  type ResolvedSecurityRuleConfig, type SecurityAlertCandidate, type SecurityRuleConfig, type WindowedSecurityRuleId
} from "./rules.ts";
import {
  SecurityEventRejectedError, asSecurityStoreError, insertSecurityEvent, loadRecentSecurityEventActions, loadSecurityEventCorrelation, loadSecurityEventWindow, loadUnknownActionEvents, securityEventExists
} from "./store.ts";

/**
 * WP-MC13a K5: RECORDEREN. Én inngang for produsentene: `record(event)` validerer, lagrer, evaluerer reglene over et BEGRENSET vindu, oppretter varsler idempotent og returnerer intensjonene; varslingen går til `AlertSink` ETTER commit.
 *
 * GARANTIER (hver er testet mot ekte Postgres, `wpmc13a-recorder.test.ts`):
 *  - Én tenant-transaksjon per hendelse (RLS gjelder); hendelsen og varslene committes SAMMEN eller ikke i det hele tatt.
 *  - En advisory-lås per tenant serialiserer registreringene: to samtidige hendelser som krysser terskelen gir NØYAKTIG ÉN varsel (den andre utvider det). Den delvise unike indeksen i databasen er ekstra forsvar.
 *  - FEIL-SIKKER, ingen stille drop: en ugyldig hendelse, en hemmelighet i et felt, en reservert handling, et urimelig tidspunkt eller en lagringsfeil KASTER (`SecurityEventRejectedError` / `SecurityEventStoreError`) med en kode, aldri verdien.
 *    Produsentene kan senere velge best-effort (fange og lage en egen incident); det valget er deres, ikke recorderens.
 *  - FLOMVERN: tak per tenant og handling (kritiske hendelser har en reserve); overskridelse lagres som ÉN aggregert `plane.flood`-hendelse og telles på flom-varselet (`flood.ts`).
 *  - IDEMPOTENT: samme `event_id` to ganger gir samme rad og samme varsler (`status: "duplicate"`); intensjonene returneres også da.
 *  - VARSLING etter commit via `AlertSink`, med tidsavbrudd; en feil gir en `channel_failure`-varsel med intensjonen `health_alert` (ikke stille), og utboks-sporet gjør at `dispatchPending` prøver igjen.
 *  - Ingen modell, ingen LLM: recorderen kjenner ingen modellgateway (strukturvakten feller et slikt import).
 */

export const SECURITY_EVENT_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const SECURITY_DELIVERY_MAX_ATTEMPTS = 8;
const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000;
const UNKNOWN_ROWS_LIMIT = 5;
const SAFE_CODE = /^[a-z][a-z0-9_]{1,60}$/;

export interface SecurityAlertRef {
  alert_id: string;
  rule_id: SecurityRuleId;
  severity: SecurityRisk;
  state: SecurityAlertState;
  count: number;
  /** Varselet ble opprettet av denne registreringen. */
  created: boolean;
  /** Alvoret gikk opp, eller varselet fikk nye intensjoner. */
  escalated: boolean;
}

export interface SecurityDeliverySummary {
  attempted: number;
  delivered: number;
  failed: number;
  /** Feilkodene (kort, unike): aldri leverandørtekst. */
  codes: string[];
}
const NO_DELIVERY = (): SecurityDeliverySummary => ({ attempted: 0, delivered: 0, failed: 0, codes: [] });

export type SecurityRecordResult =
  | { status: "disabled"; alerts: []; intents: []; delivery: SecurityDeliverySummary }
  | {
      status: "recorded" | "duplicate" | "flooded";
      event_id: string;
      alerts: SecurityAlertRef[];
      /** Unionen av varslenes intensjoner (kanonisk rekkefølge), pluss `health_alert` hvis leveringen feilet. */
      intents: MinimumResponseIntent[];
      delivery: SecurityDeliverySummary;
      /** Kun ved `flooded`: hvilket tak som slo inn. Selve hendelsen er ikke lagret; flom-hendelsen og flom-varselet er det. */
      suppressed?: "action_cap" | "tenant_cap" | "hard_cap";
    };

/** Porten produsentene (og fasaden) bruker. `enabled: false` er no-op-fasaden: den berører aldri databasen. */
export interface SecurityEventRecorderPort {
  readonly enabled: boolean;
  record(event: unknown): Promise<SecurityRecordResult>;
  acknowledgeAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<SecurityAlert>;
  resolveAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<SecurityAlert>;
  dispatchPending(options?: { tenantIds?: readonly string[]; limit?: number }): Promise<SecurityDeliverySummary>;
}

export class SecurityEventsDisabledError extends Error {
  constructor() {
    super("security_events_disabled: JARVIS_MC_SECEVENTS er ikke true");
    this.name = "SecurityEventsDisabledError";
  }
}

/**
 * No-op-fasaden når flagget er AV: `record` gjør ingenting og berører ingen database (differensialtest mot main), og endrer-metodene avviser (det finnes ingen varsler å endre).
 * Den tar ingen pool: det finnes ingen vei til databasen herfra.
 */
export class NoopSecurityEventRecorder implements SecurityEventRecorderPort {
  readonly enabled = false;
  record(): Promise<SecurityRecordResult> {
    return Promise.resolve({ status: "disabled", alerts: [], intents: [], delivery: NO_DELIVERY() });
  }
  acknowledgeAlert(): Promise<SecurityAlert> {
    return Promise.reject(new SecurityEventsDisabledError());
  }
  resolveAlert(): Promise<SecurityAlert> {
    return Promise.reject(new SecurityEventsDisabledError());
  }
  dispatchPending(): Promise<SecurityDeliverySummary> {
    return Promise.resolve(NO_DELIVERY());
  }
}

export interface SecurityEventRecorderOptions {
  pool: pg.Pool;
  /** Eierens SYSTEMTENANT: lagringsstedet for plattform-scope-hendelser (ekte plattformplan er MC9). Utelatt: plattformhendelser avvises (`platform_scope_unavailable`). */
  platformTenantId?: string;
  /** Leveringsporten (K6). Utelatt: varsler som krever melding feiler lukket (`no_sink`), gir `channel_failure` og blir liggende i utboksen. */
  sink?: AlertSink;
  config?: SecurityRuleConfig;
  flood?: Partial<SecurityFloodConfig>;
  /** Millisekunder siden epoke. Injiserbar for tester. */
  clock?: () => number;
  /** Lager varsel-id-er (UUID). Injiserbar for tester. */
  newId?: () => string;
  /** Tidsavbrudd for én levering (ms, standard 10 000). */
  deliveryTimeoutMs?: number;
  /** Tenantlisten `dispatchPending` bruker når ingen oppgis (standard: tenantkatalogen). */
  listTenantIds?: () => Promise<readonly string[]>;
  log?: (line: Record<string, unknown>) => void;
}

interface TxOutcome {
  status: "recorded" | "duplicate" | "flooded";
  suppressed?: "action_cap" | "tenant_cap" | "hard_cap";
  refs: SecurityAlertRef[];
  /** Alle varslene hendelsen hører til (opprettet eller utvidet); `deliverAll` plukker de som krever melding. */
  alerts: StoredSecurityAlert[];
  intents: MinimumResponseIntent[];
}

const hourBucket = (ms: number): number => Math.floor(ms / 3_600_000);

/** Reglene som mates av en handling (kun hendelsesregler; hjelpereglene har ingen handlinger). */
function rulesFeeding(action: SecurityEventAction): typeof SECURITY_RULES {
  return SECURITY_RULES.filter((r) => (r.actions as readonly string[]).includes(action));
}

/**
 * Risikoen flomvernet bruker for reserven: hendelsens egen risiko, løftet til alvorsgulvet til enkelthendelsesreglene handlingen mates inn i. En gjenopprettingsforespørsel, break-glass, ny passkey eller en revisjonssjekkpunktfeil har et kritisk gulv
 * uansett hva produsenten merket dem med, så en produsent som setter «high» kan ikke gjøre dem utsatt for en flom av støy. Aldri lavere enn hendelsens egen risiko.
 */
function floodRisk(event: SecurityEvent): SecurityRisk {
  let risk: SecurityRisk = event.risk;
  for (const r of rulesFeeding(event.action)) if (r.mode === "each") risk = maxSecurityRisk(risk, r.severity);
  return risk;
}

function canonical(intents: Iterable<MinimumResponseIntent>): MinimumResponseIntent[] {
  const set = new Set(intents);
  return MINIMUM_RESPONSE_INTENTS.filter((i) => set.has(i));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise<T | "timeout">((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export class SecurityEventRecorder implements SecurityEventRecorderPort {
  readonly enabled = true;
  private readonly cfg: ResolvedSecurityRuleConfig;
  private readonly flood: SecurityFloodConfig;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly log: (line: Record<string, unknown>) => void;

  constructor(private readonly options: SecurityEventRecorderOptions) {
    // En ødelagt konfigurasjon er en oppstartsfeil (kaster her), ikke et stille svakere regelsett.
    this.cfg = resolveSecurityRuleConfig(options.config);
    this.flood = resolveSecurityFloodConfig(options.flood);
    this.clock = options.clock ?? (() => Date.now());
    this.newId = options.newId ?? (() => randomUUID());
    this.log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  }

  async record(raw: unknown): Promise<SecurityRecordResult> {
    const event = this.validate(raw);
    const nowMs = this.clock();
    const occurredMs = Date.parse(event.occurred_at);
    if (occurredMs > nowMs + SECURITY_RULE_FUTURE_SKEW_MS || occurredMs < nowMs - SECURITY_EVENT_MAX_AGE_MS) throw new SecurityEventRejectedError("occurred_at_out_of_range");
    const storageTenant = this.storageTenantFor(event.scope);
    let tx: TxOutcome;
    try {
      tx = await withTenantTransaction(this.options.pool, storageTenant, (client) => this.recordInTransaction(client, storageTenant, event, nowMs));
    } catch (err) {
      if (err instanceof SecurityEventRejectedError) throw err;
      throw asSecurityStoreError(err);
    }
    const delivery = await this.deliverAll(storageTenant, tx.alerts, event.correlation_id);
    const intents = canonical([...tx.intents, ...(delivery.failed > 0 ? (["health_alert"] as const) : [])]);
    return { status: tx.status, event_id: event.event_id, alerts: tx.refs, intents, delivery, ...(tx.suppressed === undefined ? {} : { suppressed: tx.suppressed }) };
  }

  async acknowledgeAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<SecurityAlert> {
    return this.transition(tenantId, (client) => acknowledgeSecurityAlert(client, tenantId, alertId, actor, reason));
  }

  async resolveAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<SecurityAlert> {
    return this.transition(tenantId, (client) => resolveSecurityAlert(client, tenantId, alertId, actor, reason));
  }

  /**
   * Utboksen: leverer varsler som krever melding og ikke er levert (etter en krasj mellom commit og levering, eller en kanalfeil), med eksponentiell pause. Kjøres periodisk av oppstarten. Tenantene er oppgitt eller kommer fra tenantkatalogen.
   * Én feil i én tenant stopper ikke de andre.
   */
  async dispatchPending(options: { tenantIds?: readonly string[]; limit?: number } = {}): Promise<SecurityDeliverySummary> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
    const tenants = options.tenantIds ?? (await (this.options.listTenantIds ?? (() => listAllTenantIds(this.options.pool, 500, { quiet: true })))());
    const total = NO_DELIVERY();
    for (const tenantId of tenants) {
      try {
        const pending = await withTenantTransaction(this.options.pool, tenantId, (client) => listPendingSecurityAlertNotifications(client, tenantId, SECURITY_DELIVERY_MAX_ATTEMPTS, limit));
        for (const alert of pending) {
          const correlation = await withTenantTransaction(this.options.pool, tenantId, (client) => loadSecurityEventCorrelation(client, tenantId, alert.first_event_id));
          const summary = await this.deliverAll(tenantId, [alert], correlation);
          total.attempted += summary.attempted;
          total.delivered += summary.delivered;
          total.failed += summary.failed;
          for (const code of summary.codes) if (!total.codes.includes(code)) total.codes.push(code);
        }
      } catch (err) {
        total.failed += 1;
        const code = `dispatch_${asSecurityStoreError(err).sqlstate ?? "failed"}`.toLowerCase();
        if (!total.codes.includes(code)) total.codes.push(code);
        this.log({ msg: "security_alert_dispatch_tenant_failed", code });
      }
    }
    return total;
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Intern
  // ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private validate(raw: unknown): SecurityEvent {
    const parsed = SecurityEventSchema.safeParse(raw);
    if (!parsed.success) throw new SecurityEventRejectedError("invalid_event");
    if ((SECURITY_EVENT_RESERVED_ACTIONS as readonly string[]).includes(parsed.data.action)) throw new SecurityEventRejectedError("reserved_action");
    return parsed.data;
  }

  private storageTenantFor(scope: SecurityEventScope): string {
    if (scope.kind === "org") return scope.tenant_id;
    if (this.options.platformTenantId === undefined) throw new SecurityEventRejectedError("platform_scope_unavailable");
    return this.options.platformTenantId;
  }

  private async transition(tenantId: string, fn: (client: pg.PoolClient) => Promise<StoredSecurityAlert>): Promise<SecurityAlert> {
    try {
      return toSecurityAlert(await withTenantTransaction(this.options.pool, tenantId, fn));
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as { name?: string }).name === "SecurityAlertTransitionError") throw err;
      throw asSecurityStoreError(err);
    }
  }

  private async recordInTransaction(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number): Promise<TxOutcome> {
    // Per-tenant-lås (transaksjonsnivå): registreringene serialiseres, så terskelkryssing, flomtelling og varselopprettelse er atomiske på tvers av prosesser.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis.security-event-plane:${tenantId}`]);
    const exists = await securityEventExists(client, tenantId, event.event_id);
    if (!exists) {
      const recent = await loadRecentSecurityEventActions(client, tenantId, this.flood.window_ms, securityFloodHardCap(this.flood));
      const decision = decideSecurityFlood(this.flood, recent, { action: event.action, risk: floodRisk(event) });
      if (!decision.admit) return this.recordFlood(client, tenantId, event, nowMs, decision.reason);
      await insertSecurityEvent(client, tenantId, event);
    }
    const candidates = await this.evaluate(client, tenantId, event, nowMs);
    const outcomes: AlertUpsertOutcome[] = [];
    for (const candidate of candidates) outcomes.push(await upsertSecurityAlert(client, tenantId, candidate, this.newId));
    return this.outcomeOf(exists ? "duplicate" : "recorded", outcomes);
  }

  private outcomeOf(status: TxOutcome["status"], outcomes: readonly AlertUpsertOutcome[], suppressed?: TxOutcome["suppressed"]): TxOutcome {
    return {
      status,
      ...(suppressed === undefined ? {} : { suppressed }),
      refs: outcomes.map((o) => ({ alert_id: o.alert.alert_id, rule_id: o.alert.rule_id, severity: o.alert.severity, state: o.alert.state, count: o.alert.event_count, created: o.created, escalated: o.severity_raised || o.intents_added })),
      alerts: outcomes.map((o) => o.alert),
      intents: canonical(outcomes.flatMap((o) => o.alert.minimum_response))
    };
  }

  /** Regelvinduet: kun handlingene som mater reglene hendelsen hører til, i det lengste vinduet blant terskelreglene, med et hardt tak; pluss fail-closed-rader med ukjent handling. */
  private async evaluate(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number): Promise<SecurityAlertCandidate[]> {
    const feeding = rulesFeeding(event.action);
    const windowed = feeding.filter((r) => r.mode === "windowed");
    const windowMs = windowed.reduce((max, r) => Math.max(max, this.cfg.rules[r.id as WindowedSecurityRuleId].window_ms), 0);
    const loaded = windowMs === 0 ? [] : await loadSecurityEventWindow(client, tenantId, [...new Set(windowed.flatMap((r) => r.actions))], nowMs - windowMs, nowMs + SECURITY_RULE_FUTURE_SKEW_MS, SECURITY_RULE_MAX_EVENTS);
    const unknownRows = await loadUnknownActionEvents(client, tenantId, nowMs - 3_600_000, UNKNOWN_ROWS_LIMIT);
    const evaluation = evaluateSecurityRules([event, ...loaded, ...unknownRows], nowMs, this.cfg);
    return evaluation.alerts.filter((a) => a.rule_id === "unknown_event" || a.event_ids.includes(event.event_id));
  }

  /** Flomveien: selve hendelsen lagres IKKE; ÉN deterministisk flom-hendelse per (tenant, vindu) lagres og flom-varselet teller hver undertrykte hendelse. */
  private async recordFlood(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number, reason: "action_cap" | "tenant_cap" | "hard_cap"): Promise<TxOutcome> {
    const markerId = securityFloodMarkerId(tenantId, Math.floor(nowMs / this.flood.window_ms));
    const marker: SecurityEvent = {
      schema_version: 1,
      event_id: markerId,
      scope: event.scope,
      actor: { kind: "system", ref: "security-event-plane" },
      action: "plane.flood",
      risk: "high",
      reason: "flood_suppressed",
      source: "security_event_plane",
      occurred_at: new Date(nowMs).toISOString(),
      correlation_id: markerId,
      detail: { suppressed_count: 1 }
    };
    await insertSecurityEvent(client, tenantId, marker);
    const evaluation = evaluateSecurityRules([marker], nowMs, this.cfg);
    const candidate = evaluation.alerts.find((a) => a.rule_id === "event_flood");
    if (candidate === undefined) throw new SecurityEventRejectedError("invalid_event");
    // Hver undertrykte hendelse øker flom-varselet med 1 (første gang opprettes det med 1).
    const outcome = await upsertSecurityAlert(client, tenantId, candidate, this.newId, { increment: true });
    this.log({ msg: "security_event_flood", reason, action: event.action });
    return this.outcomeOf("flooded", [outcome], reason);
  }

  private async deliverOne(notification: SecurityAlertNotification): Promise<AlertDeliveryResult> {
    const sink = this.options.sink;
    if (sink === undefined) return { ok: false, code: "no_sink" };
    try {
      const result = await withTimeout(sink.deliver(notification), this.options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS);
      if (result === "timeout") return { ok: false, code: "delivery_timeout" };
      if (result.ok === true) return { ok: true };
      return { ok: false, code: typeof result.code === "string" && SAFE_CODE.test(result.code) ? result.code : "delivery_failed" };
    } catch {
      return { ok: false, code: "delivery_threw" };
    }
  }

  /** Leverer varslene som krever melding og ikke er levert (ETTER commit), fører utboks-sporet og lager et `channel_failure`-varsel (intensjon `health_alert`) når en levering feiler. */
  private async deliverAll(tenantId: string, alerts: readonly StoredSecurityAlert[], correlationId: string | null): Promise<SecurityDeliverySummary> {
    const summary = NO_DELIVERY();
    for (const alert of alerts) {
      if (!(alert.notify_required && alert.notified_at === null && alert.state === "open")) continue;
      summary.attempted += 1;
      const notification: SecurityAlertNotification = {
        alert_id: alert.alert_id,
        scope: storedAlertScope(alert),
        rule_id: alert.rule_id,
        severity: alert.severity,
        intents: alert.minimum_response,
        correlation_id: correlationId,
        occurred_at: alert.window_end
      };
      const result = await this.deliverOne(notification);
      if (result.ok) summary.delivered += 1;
      else {
        summary.failed += 1;
        if (!summary.codes.includes(result.code)) summary.codes.push(result.code);
      }
      await this.bookkeep(tenantId, alert, result);
    }
    return summary;
  }

  private async bookkeep(tenantId: string, alert: StoredSecurityAlert, result: AlertDeliveryResult): Promise<void> {
    try {
      await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        if (result.ok) {
          await markSecurityAlertNotified(client, tenantId, alert.alert_id);
          return;
        }
        await markSecurityAlertNotifyFailed(client, tenantId, alert.alert_id, result.code);
        const def = SECURITY_RULES.find((r) => r.id === "channel_failure");
        const nowIso = new Date(this.clock()).toISOString();
        const scope = storedAlertScope(alert);
        const candidate: SecurityAlertCandidate = {
          rule_id: "channel_failure",
          scope,
          dedupe_key: `channel_failure:${securityScopeKey(scope)}:${hourBucket(this.clock())}`,
          severity: def?.severity ?? "medium",
          first_event_id: SECURITY_ZERO_EVENT_ID,
          count: 1,
          window: { start: nowIso, end: nowIso },
          minimum_response: canonical(def?.intents ?? ["health_alert"]),
          event_ids: []
        };
        await upsertSecurityAlert(client, tenantId, candidate, this.newId, { increment: true });
      });
    } catch (err) {
      // Bokholdet feilet (databasen): varselet står uendret i utboksen og plukkes opp av `dispatchPending`. Feilen er synlig i loggen (kun kode).
      this.log({ msg: "security_alert_bookkeeping_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" });
    }
  }
}

/**
 * Lager recorderen. `enabled: false` gir no-op-fasaden (ingen pool, ingen database, ingen kode utført utover selve kallet). Med `enabled: true` kreves en pool; en ødelagt konfigurasjon kaster her (oppstartsfeil).
 */
export function createSecurityEventRecorder(args: { enabled: false } | ({ enabled: true } & SecurityEventRecorderOptions)): SecurityEventRecorderPort {
  if (!args.enabled) return new NoopSecurityEventRecorder();
  const { enabled: _enabled, ...options } = args;
  void _enabled;
  return new SecurityEventRecorder(options);
}
