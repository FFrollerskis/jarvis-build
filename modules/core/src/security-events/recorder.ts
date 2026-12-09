import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_EVENT_RESERVED_ACTIONS, SECURITY_REF_PATTERN, SecurityActorSchema, SecurityAlertReasonCodeSchema, SecurityEventSchema, maxSecurityRisk,
  type MinimumResponseIntent, type SecurityActor, type SecurityAlert, type SecurityAlertReasonCode, type SecurityAlertState, type SecurityEvent, type SecurityEventAction, type SecurityEventScope, type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { listAllTenantIds } from "../services/tenant-catalog.ts";
import {
  SecurityAlertTransitionError, abandonStaleSecurityAlerts, acknowledgeSecurityAlert, claimSecurityAlertDelivery, countRecentlyNotifiedSecurityAlerts, deferSecurityAlertDelivery, findSecurityAlertsByDedupeKeys, listDeliverableSecurityAlerts,
  listStalledSecurityAlerts, markSecurityAlertNotified, markSecurityAlertNotifyFailed, resolveSecurityAlert, storedAlertScope, toSecurityAlert, upsertSecurityAlert,
  type AlertUpsertOutcome, type StoredSecurityAlert
} from "./alerts.ts";
import type { AlertDeliveryResult, AlertSink, SecurityAlertNotification } from "./alert-sink.ts";
import { DEFERRAL_CODE, deliveryIntents, resolveSecurityDeliveryConfig, securityAlertNeverAbandoned, securityDeliveryRank, type SecurityDeliveryConfig } from "./delivery.ts";
import { decideSecurityFlood, resolveSecurityFloodConfig, securityFloodHardCap, securityFloodMarkerId, type SecurityFloodConfig } from "./flood.ts";
import {
  SECURITY_RULES, SECURITY_RULE_EFFECTIVE_SKEW_MS, SECURITY_RULE_FUTURE_SKEW_MS, SECURITY_RULE_MAX_EVENTS, SECURITY_ZERO_EVENT_ID, evaluateSecurityRules, resolveSecurityRuleConfig, securityScopeKey,
  type ResolvedSecurityRuleConfig, type SecurityAlertCandidate, type SecurityRuleConfig, type WindowedSecurityRuleId
} from "./rules.ts";
import {
  SecurityEventRejectedError, asSecurityStoreError, insertSecurityEvent, loadRecentSecurityEventActions, loadSecurityEventById, loadSecurityEventCorrelation, loadSecurityEventWindow, loadUnknownActionEvents, sameSecurityEventContent
} from "./store.ts";
import { DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY, type SecurityAlertTriageAuthority } from "./triage.ts";

/**
 * WP-MC13a K5: RECORDEREN. Én inngang for produsentene: `record(event, { boundTenantId })` validerer, lagrer, evaluerer reglene over et BEGRENSET vindu, oppretter varsler idempotent og returnerer intensjonene; varslingen går til `AlertSink` ETTER commit.
 *
 * GARANTIER (hver er testet mot ekte Postgres, `wpmc13a-recorder.test.ts` og `wpmc13a-delivery.test.ts`):
 *  - Én tenant-transaksjon per hendelse (RLS gjelder); hendelsen og varslene committes SAMMEN eller ikke i det hele tatt. TENANTEN KOMMER FRA KALLERENS KONTEKST (`boundTenantId`), ikke fra nyttelasten: et avvik avvises (`tenant_mismatch`).
 *  - En advisory-lås per tenant serialiserer registreringene: to samtidige hendelser som krysser terskelen gir NØYAKTIG ÉN varsel (den andre utvider det). Den delvise unike indeksen i databasen er ekstra forsvar.
 *  - FEIL-SIKKER, ingen stille drop: en ugyldig hendelse, en hemmelighet i et felt, en reservert handling, et urimelig tidspunkt, en tenant som ikke er kallerens eller en lagringsfeil KASTER (`SecurityEventRejectedError` / `SecurityEventStoreError`) med en kode, aldri verdien.
 *  - FLOMVERN: tak per tenant, scope og handling (effektivt høy-alvor har en reserve); overskridelse lagres som ÉN aggregert `plane.flood`-hendelse, telles på flom-varselet, og intensjonene til enkeltreglene for den undertrykte hendelsen returneres (`flood.ts`).
 *  - IDEMPOTENT: samme `event_id` med samme innhold to ganger gir samme rad og samme varsler (`status: "duplicate"`), uten nye varsler; samme id med ANNET innhold avvises (`event_id_conflict`).
 *  - LEVERING (leveringsmodellen, `delivery.ts`): ETTER commit, med lease (høyst én sending per varsel per lease), pause for alle forsøk, aldri oppgitt for høy alvor, `delivery_rate_limited` er en utsettelse og ikke et forsøk. `record()` venter IKKE på leveringen som standard
 *    (`delivery: "deferred"`: utboksen er sikkerhetsnettet og et valgfritt bakgrunnsforsøk kjøres uten å bli ventet på); `delivery: "inline"` venter, med en tidsgrense som AVBRYTER sendingen (AbortSignal).
 *  - Anerkjenne og løse er FAIL-CLOSED: en person med et verifisert eierbevis (`SecurityAlertTriageAuthority`, standard nekt alt), aldri en tjeneste, aldri et system.
 *  - Ingen modell, ingen LLM: recorderen kjenner ingen modellgateway (strukturvakten feller et slikt import).
 */

export const SECURITY_EVENT_MAX_AGE_MS = 7 * 24 * 3_600_000;
const SAFE_CODE = /^[a-z][a-z0-9_]{1,60}$/;
const UNKNOWN_ROWS_LIMIT = 5;
/** Katalogfunksjonen gir høyst 1000 tenants (hennes eget tak): treffes taket meldes det synlig (`tenant_catalog_truncated`). */
const TENANT_CATALOG_LIMIT = 1_000;
const SWEEP_ABANDON_LIMIT = 200;
/** Vinduet for sveipets rettferdighetsrekkefølge (NF-2): antall levert siste time per tenant og alvorsrang. Samme tidsrom som timebudsjettet i kanalen. */
const FAIRNESS_WINDOW_MS = 3_600_000;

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
  /** Sendinger som nådde sinken og fikk et svar (levert eller mislykket). En utsettelse er IKKE et forsøk. */
  attempted: number;
  delivered: number;
  failed: number;
  /** Utsatt av timebudsjettet (`delivery_rate_limited`): ikke et forsøk, ikke en feil; prøves igjen ved neste sveip. */
  deferred: number;
  /** Lavalvor-varsler som ble oppgitt synlig i denne kjøringen (aldri høy/kritisk). */
  abandoned: number;
  /** Høye/kritiske varsler som står fast (uleverte etter for mange forsøk eller for lenge): gis aldri opp, men gir `health_alert`. */
  stalled: number;
  /** `record()` i `deferred`-modus: varsler overlatt til en bakgrunnslevering (utfallet kjenner ikke `record()`). */
  scheduled: number;
  /** Feilkodene (kort, unike): aldri leverandørtekst. */
  codes: string[];
  /** `health_alert` når en levering feilet, et høyt varsel står fast eller et lavalvor-varsel ble oppgitt (ikke ved utsettelser alene). */
  intents: MinimumResponseIntent[];
}
const NO_DELIVERY = (): SecurityDeliverySummary => ({ attempted: 0, delivered: 0, failed: 0, deferred: 0, abandoned: 0, stalled: 0, scheduled: 0, codes: [], intents: [] });
const addCode = (summary: SecurityDeliverySummary, code: string): void => {
  if (!summary.codes.includes(code)) summary.codes.push(code);
};

export type SecurityRecordResult =
  | { status: "disabled"; alerts: []; intents: []; delivery: SecurityDeliverySummary }
  | {
      status: "recorded" | "duplicate" | "flooded";
      event_id: string;
      alerts: SecurityAlertRef[];
      /** Unionen av varslenes intensjoner (kanonisk rekkefølge), intensjonene til enkeltreglene for en undertrykt hendelse, og `health_alert` hvis en innebygd levering feilet. */
      intents: MinimumResponseIntent[];
      delivery: SecurityDeliverySummary;
      /** Kun ved `flooded`: hvilket tak som slo inn (`high_cap`: taket for høy-alvor-hendelser, `hard_cap`: det harde taket). Selve hendelsen er ikke lagret; flom-hendelsen og flom-varselet er det. */
      suppressed?: "action_cap" | "tenant_cap" | "high_cap" | "hard_cap";
    };

/** Valg per `record()`-kall. `boundTenantId` er PÅKREVD: tenanten fra kallerens transaksjonskontekst (aldri fra nyttelasten). */
export interface SecurityRecordOptions {
  /** Org-hendelser må tilhøre denne tenanten; plattformhendelser godtas kun når den er systemtenanten (`platformTenantId`). Avvik gir `tenant_mismatch`, manglende binding `tenant_binding_missing`. */
  boundTenantId: string;
  /** `deferred` (standard): ikke vent på leveringen (utboksen er sikkerhetsnettet; et bakgrunnsforsøk startes). `inline`: vent på sendingen, med tidsgrense som avbryter den. */
  delivery?: "deferred" | "inline";
  /** Kun `inline`: tidsgrensen for én sending (ms, 100 til halve leasen). Standard er `delivery.timeout_ms` i konfigurasjonen. */
  deliveryTimeoutMs?: number;
}

/** Porten produsentene (og fasaden) bruker. `enabled: false` er no-op-fasaden: den berører aldri databasen. */
export interface SecurityEventRecorderPort {
  readonly enabled: boolean;
  record(event: unknown, options: SecurityRecordOptions): Promise<SecurityRecordResult>;
  acknowledgeAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof: unknown): Promise<SecurityAlert>;
  resolveAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof: unknown): Promise<SecurityAlert>;
  dispatchPending(options?: { tenantIds?: readonly string[]; limit?: number }): Promise<SecurityDeliverySummary>;
  /** Venter til alle bakgrunnsleveringer (`deferred`) er ferdige (nedstenging og tester). */
  flushDeliveries(): Promise<void>;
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
  flushDeliveries(): Promise<void> {
    return Promise.resolve();
  }
}

export interface SecurityEventRecorderOptions {
  pool: pg.Pool;
  /** Eierens SYSTEMTENANT: lagringsstedet for plattform-scope-hendelser (ekte plattformplan er MC9). Utelatt: plattformhendelser avvises (`platform_scope_unavailable`). */
  platformTenantId?: string;
  /** Leveringsporten (K6). Utelatt: varsler som krever melding feiler lukket (`no_sink`), gir `channel_failure` og blir liggende i utboksen (høy alvor gis aldri opp). */
  sink?: AlertSink;
  config?: SecurityRuleConfig;
  flood?: Partial<SecurityFloodConfig>;
  /** Leveringsmodellen (lease, tak for lavalvor, pause, tidsgrense): validerte grenser, dokumenterte standarder (`delivery.ts`). */
  delivery?: Partial<SecurityDeliveryConfig>;
  /** Autoriteten for å anerkjenne/løse (standard: nekt alt). */
  triageAuthority?: SecurityAlertTriageAuthority;
  /** Millisekunder siden epoke. Injiserbar for tester. */
  clock?: () => number;
  /** Lager varsel-id-er (UUID). Injiserbar for tester. */
  newId?: () => string;
  /** Tenantlisten `dispatchPending` bruker når ingen oppgis (standard: tenantkatalogen, høyst 1000). */
  listTenantIds?: () => Promise<readonly string[]>;
  log?: (line: Record<string, unknown>) => void;
}

interface TxOutcome {
  status: "recorded" | "duplicate" | "flooded";
  suppressed?: "action_cap" | "tenant_cap" | "high_cap" | "hard_cap";
  refs: SecurityAlertRef[];
  /** Alle varslene hendelsen hører til (opprettet eller utvidet); leveringen plukker de som krever melding. */
  alerts: StoredSecurityAlert[];
  intents: MinimumResponseIntent[];
}

const hourBucket = (ms: number): number => Math.floor(ms / 3_600_000);

/** Reglene som mates av en handling (kun hendelsesregler; hjelpereglene har ingen handlinger). */
function rulesFeeding(action: SecurityEventAction): typeof SECURITY_RULES {
  return SECURITY_RULES.filter((r) => (r.actions as readonly string[]).includes(action));
}

/**
 * Risikoen flomvernet bruker for reservene (NF-5: én reserve PER NIVÅ): det høyeste av hendelsens egen risiko og alvorsgulvet til enkeltreglene (`each`) handlingen mates inn i. En gjenopprettingsforespørsel, break-glass, ny passkey eller en
 * revisjonssjekkpunktfeil har et kritisk gulv (kritisk reserve), og en hemmelighetsanomali, en ny mottaker eller et tenant-escape-forsøk har et høyt gulv (høy-reserven, ikke den kritiske), uansett hva produsenten merket dem med (A-F3). Aldri lavere enn hendelsens egen risiko.
 */
function floodRisk(event: SecurityEvent): SecurityRisk {
  let risk = event.risk;
  for (const r of rulesFeeding(event.action)) {
    if (r.mode === "each") risk = maxSecurityRisk(risk, r.severity);
  }
  return risk;
}

function canonical(intents: Iterable<MinimumResponseIntent>): MinimumResponseIntent[] {
  const set = new Set(intents);
  return MINIMUM_RESPONSE_INTENTS.filter((i) => set.has(i));
}

const needsDelivery = (alert: StoredSecurityAlert): boolean => alert.notify_required && alert.notified_at === null && alert.state !== "resolved";

function refOf(outcome: AlertUpsertOutcome): SecurityAlertRef {
  const a = outcome.alert;
  return { alert_id: a.alert_id, rule_id: a.rule_id, severity: a.severity, state: a.state, count: a.event_count, created: outcome.created, escalated: outcome.severity_raised || outcome.intents_added };
}

export class SecurityEventRecorder implements SecurityEventRecorderPort {
  readonly enabled = true;
  private readonly cfg: ResolvedSecurityRuleConfig;
  private readonly flood: SecurityFloodConfig;
  private readonly deliveryCfg: SecurityDeliveryConfig;
  private readonly authority: SecurityAlertTriageAuthority;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly log: (line: Record<string, unknown>) => void;
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly options: SecurityEventRecorderOptions) {
    // En ødelagt konfigurasjon er en oppstartsfeil (kaster her), ikke et stille svakere regelsett.
    this.cfg = resolveSecurityRuleConfig(options.config);
    this.flood = resolveSecurityFloodConfig(options.flood);
    this.deliveryCfg = resolveSecurityDeliveryConfig(options.delivery);
    this.authority = options.triageAuthority ?? DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY;
    this.clock = options.clock ?? (() => Date.now());
    this.newId = options.newId ?? (() => randomUUID());
    this.log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  }

  async record(raw: unknown, options: SecurityRecordOptions): Promise<SecurityRecordResult> {
    const mode = options?.delivery ?? "deferred";
    if (mode !== "deferred" && mode !== "inline") throw new SecurityEventRejectedError("delivery_option_invalid");
    const timeoutMs = options?.deliveryTimeoutMs ?? this.deliveryCfg.timeout_ms;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs * 2 > this.deliveryCfg.lease_ms) throw new SecurityEventRejectedError("delivery_option_invalid");
    const bound = options?.boundTenantId;
    if (typeof bound !== "string" || !SECURITY_REF_PATTERN.test(bound)) throw new SecurityEventRejectedError("tenant_binding_missing");
    const event = this.validate(raw);
    const nowMs = this.clock();
    const occurredMs = Date.parse(event.occurred_at);
    if (occurredMs > nowMs + SECURITY_RULE_FUTURE_SKEW_MS || occurredMs < nowMs - SECURITY_EVENT_MAX_AGE_MS) throw new SecurityEventRejectedError("occurred_at_out_of_range");
    const storageTenant = this.storageTenantFor(event.scope);
    // Tenanten kommer fra kallerens kontekst: en org-hendelse for en annen tenant, eller en plattformhendelse fra en annen tenant enn systemtenanten, avvises (en produsent i tenant A kan ikke skrive for tenant B).
    if ((event.scope.kind === "org" ? event.scope.tenant_id : this.options.platformTenantId) !== bound) throw new SecurityEventRejectedError("tenant_mismatch");
    let tx: TxOutcome;
    try {
      tx = await withTenantTransaction(this.options.pool, storageTenant, (client) => this.recordInTransaction(client, storageTenant, event, nowMs));
    } catch (err) {
      if (err instanceof SecurityEventRejectedError) throw err;
      throw asSecurityStoreError(err);
    }
    const pending = tx.alerts.filter(needsDelivery);
    let delivery: SecurityDeliverySummary;
    if (mode === "inline") {
      delivery = await this.deliverAll(storageTenant, pending, event.correlation_id, timeoutMs);
    } else {
      delivery = NO_DELIVERY();
      if (pending.length > 0) {
        delivery.scheduled = pending.length;
        this.scheduleBackground(storageTenant, pending, event.correlation_id, timeoutMs);
      }
    }
    const intents = canonical([...tx.intents, ...delivery.intents]);
    return { status: tx.status, event_id: event.event_id, alerts: tx.refs, intents, delivery, ...(tx.suppressed === undefined ? {} : { suppressed: tx.suppressed }) };
  }

  async acknowledgeAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof: unknown): Promise<SecurityAlert> {
    return this.triage("acknowledge", tenantId, alertId, actor, reason, proof);
  }

  async resolveAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof: unknown): Promise<SecurityAlert> {
    return this.triage("resolve", tenantId, alertId, actor, reason, proof);
  }

  /** Venter til alle bakgrunnsleveringer er ferdige (de fanger egne feil; denne kaster aldri). */
  async flushDeliveries(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /**
   * Utboksen (sikkerhetsnettet): finner varsler som krever melding og ikke er levert (etter en krasj mellom commit og levering, en kanalfeil eller et utsatt timebudsjett), i ALVORSRANG på tvers av alle tenants (kritisk, høy, så resten, eldste først),
   * og leverer dem med lease og pause. Først rydder den: lavalvor som har brukt opp forsøkene eller er foreldet oppgis synlig (`abandoned`), og høye/kritiske som står fast telles (`stalled`, `health_alert`) og gis aldri opp.
   * Tenantene er oppgitt eller kommer fra tenantkatalogen (høyst 1000; trunkering er synlig). Én feil i én tenant stopper ikke de andre.
   */
  async dispatchPending(options: { tenantIds?: readonly string[]; limit?: number } = {}): Promise<SecurityDeliverySummary> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
    const total = NO_DELIVERY();
    let tenants: readonly string[];
    try {
      tenants = options.tenantIds ?? (await (this.options.listTenantIds ?? (() => listAllTenantIds(this.options.pool, TENANT_CATALOG_LIMIT, { quiet: true })))());
    } catch {
      total.failed += 1;
      addCode(total, "dispatch_catalog_failed");
      this.log({ msg: "security_alert_dispatch_catalog_failed" });
      total.intents = deliveryIntents(total);
      return total;
    }
    if (options.tenantIds === undefined && this.options.listTenantIds === undefined && tenants.length >= TENANT_CATALOG_LIMIT) {
      addCode(total, "tenant_catalog_truncated");
      this.log({ msg: "security_alert_dispatch_tenant_catalog_truncated", limit: TENANT_CATALOG_LIMIT });
    }
    const limits = { max_attempts: this.deliveryCfg.max_attempts, stale_after_ms: this.deliveryCfg.stale_after_ms };
    /** `delivered`: hvor mange varsler av samme alvorsrang tenanten har fått levert siste time (rettferdighetsgrunnlaget, NF-2). */
    const candidates: Array<{ alert: StoredSecurityAlert; delivered: number }> = [];
    for (const tenantId of tenants) {
      try {
        const prep = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
          const abandoned = await abandonStaleSecurityAlerts(client, tenantId, limits, SWEEP_ABANDON_LIMIT);
          const stalled = await listStalledSecurityAlerts(client, tenantId, { stall_attempts: this.deliveryCfg.stall_attempts, stall_after_ms: this.deliveryCfg.stall_after_ms });
          for (const group of stalled) await upsertSecurityAlert(client, tenantId, this.stalledCandidate(tenantId, group), this.newId);
          const list = await listDeliverableSecurityAlerts(client, tenantId, limits, limit);
          const recent = list.length === 0 ? null : await countRecentlyNotifiedSecurityAlerts(client, tenantId, FAIRNESS_WINDOW_MS);
          return { abandoned: abandoned.length, stalled: stalled.reduce((n, g) => n + g.count, 0), list, recent };
        });
        total.abandoned += prep.abandoned;
        total.stalled += prep.stalled;
        for (const alert of prep.list) candidates.push({ alert, delivered: prep.recent === null ? 0 : (prep.recent[securityDeliveryRank(alert.severity)] ?? 0) });
      } catch (err) {
        total.failed += 1;
        addCode(total, `dispatch_${asSecurityStoreError(err).sqlstate ?? "failed"}`.toLowerCase());
        this.log({ msg: "security_alert_dispatch_tenant_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" });
      }
    }
    // RETTFERDIG REKKEFØLGE (NF-2): alvorsrang først (kritisk, høy, så resten), og INNEN samme rang går tenanten som har fått færrest levert siste time først, så eldste varsel. Ren eldste-først ga hver frigjorte plass til støytenantenes backlog,
    // og et nytt varsel i en stille tenant sto bak all støy som var eldre enn det.
    candidates.sort(
      (a, b) =>
        securityDeliveryRank(a.alert.severity) - securityDeliveryRank(b.alert.severity) ||
        a.delivered - b.delivered ||
        (a.alert.created_at < b.alert.created_at ? -1 : a.alert.created_at > b.alert.created_at ? 1 : 0) ||
        (a.alert.tenant_id < b.alert.tenant_id ? -1 : a.alert.tenant_id > b.alert.tenant_id ? 1 : 0) ||
        (a.alert.alert_id < b.alert.alert_id ? -1 : 1)
    );
    for (const { alert } of candidates) await this.deliverAlert(alert.tenant_id, alert, undefined, this.deliveryCfg.timeout_ms, total);
    total.intents = deliveryIntents(total);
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

  /**
   * Anerkjenn/løs: (1) aktøren er en PERSON med lukket form og en lukket årsakskode, (2) autoriteten verifiserer eierbeviset og svarer med personen beviset gjelder, og den må være aktøren, (3) selve overgangen i en tenant-transaksjon.
   * Anerkjennes et IKKE-LEVERT høyt/kritisk varsel, skrives en egen hendelse (`plane.ack_undelivered`) i samme transaksjon, og leveringen stanser IKKE: sveipet leverer fortsatt til varselet er levert («sett» er ikke «unødvendig»).
   */
  private async triage(operation: "acknowledge" | "resolve", tenantId: string, alertId: string, actorRaw: unknown, reasonRaw: unknown, proof: unknown): Promise<SecurityAlert> {
    const actor = SecurityActorSchema.safeParse(actorRaw);
    if (!actor.success) throw new SecurityAlertTransitionError("invalid_actor");
    if (actor.data.kind !== "person") throw new SecurityAlertTransitionError("actor_not_person");
    const reason = SecurityAlertReasonCodeSchema.safeParse(reasonRaw);
    if (!reason.success) throw new SecurityAlertTransitionError("invalid_reason");
    let allowed = false;
    try {
      const decision = await this.authority.authorize({ operation, tenant_id: tenantId, alert_id: alertId, actor: actor.data, reason: reason.data, proof });
      allowed = typeof decision === "object" && decision !== null && decision.allow === true && decision.person_ref === actor.data.ref;
    } catch {
      allowed = false;
    }
    if (!allowed) throw new SecurityAlertTransitionError("not_authorized");
    try {
      const stored = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        if (operation === "resolve") return resolveSecurityAlert(client, tenantId, alertId, actor.data, reason.data);
        const acked = await acknowledgeSecurityAlert(client, tenantId, alertId, actor.data, reason.data);
        if (acked.notify_required && acked.notified_at === null && securityAlertNeverAbandoned(acked.severity)) await insertSecurityEvent(client, tenantId, this.ackUndeliveredEvent(acked, actor.data));
        return acked;
      });
      return toSecurityAlert(stored);
    } catch (err) {
      if (err instanceof SecurityAlertTransitionError || err instanceof SecurityEventRejectedError) throw err;
      throw asSecurityStoreError(err);
    }
  }

  /** Sporet for «anerkjent før levert»: en reservert planhendelse (aldri fra en produsent) med varselets alvor, aktøren, og varselet som mål. Teller ikke mot flomtakene. */
  private ackUndeliveredEvent(alert: StoredSecurityAlert, actor: SecurityActor): SecurityEvent {
    return {
      schema_version: 1,
      event_id: this.newId(),
      scope: storedAlertScope(alert),
      actor,
      action: "plane.ack_undelivered",
      risk: alert.severity,
      reason: "other",
      source: "security_event_plane",
      occurred_at: new Date(this.clock()).toISOString(),
      correlation_id: alert.alert_id,
      detail: { target_kind: "alert", target_ref: alert.alert_id }
    };
  }

  private async recordInTransaction(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number): Promise<TxOutcome> {
    // Per-tenant-lås (transaksjonsnivå): registreringene serialiseres, så terskelkryssing, flomtelling og varselopprettelse er atomiske på tvers av prosesser.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis.security-event-plane:${tenantId}`]);
    const stored = await loadSecurityEventById(client, tenantId, event.event_id);
    if (stored !== null) {
      // Duplikatstien leser den LAGREDE raden: en gjenbrukt id med annet innhold er et konflikt (aldri et stille «duplikat»), og en replay lager ALDRI varsler (den henter de som finnes).
      if (!sameSecurityEventContent(stored.event, event)) throw new SecurityEventRejectedError("event_id_conflict");
      const candidates = await this.evaluate(client, tenantId, event, nowMs, stored.recorded_ms);
      const existing = await findSecurityAlertsByDedupeKeys(client, tenantId, candidates.map((c) => c.dedupe_key));
      return {
        status: "duplicate",
        refs: existing.map((a) => ({ alert_id: a.alert_id, rule_id: a.rule_id, severity: a.severity, state: a.state, count: a.event_count, created: false, escalated: false })),
        alerts: existing,
        intents: canonical(existing.flatMap((a) => a.minimum_response))
      };
    }
    const recent = await loadRecentSecurityEventActions(client, tenantId, event.scope.kind, this.flood.window_ms, securityFloodHardCap(this.flood));
    const decision = decideSecurityFlood(this.flood, recent, { action: event.action, risk: floodRisk(event) });
    if (!decision.admit) return this.recordFlood(client, tenantId, event, nowMs, decision.reason);
    await insertSecurityEvent(client, tenantId, event);
    const candidates = await this.evaluate(client, tenantId, event, nowMs, nowMs);
    const outcomes: AlertUpsertOutcome[] = [];
    for (const candidate of candidates) outcomes.push(await upsertSecurityAlert(client, tenantId, candidate, this.newId));
    return { status: "recorded", refs: outcomes.map(refOf), alerts: outcomes.map((o) => o.alert), intents: canonical(outcomes.flatMap((o) => o.alert.minimum_response)) };
  }

  /**
   * Regelvinduet: kun handlingene som mater reglene hendelsen hører til, i det lengste vinduet blant terskelreglene, med et hardt tak; pluss fail-closed-rader med ukjent handling. Reglene regner på EFFEKTIV tid
   * (`max(occurred_at, recorded_at - skjevhet)`): en hendelse som er bakdatert forbi vinduet teller likevel som «nylig lagret».
   */
  private async evaluate(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number, eventRecordedMs: number): Promise<SecurityAlertCandidate[]> {
    const feeding = rulesFeeding(event.action);
    const windowed = feeding.filter((r) => r.mode === "windowed");
    const windowMs = windowed.reduce((max, r) => Math.max(max, this.cfg.rules[r.id as WindowedSecurityRuleId].window_ms), 0);
    const loaded = windowMs === 0 ? [] : await loadSecurityEventWindow(client, tenantId, [...new Set(windowed.flatMap((r) => r.actions))], nowMs - windowMs, nowMs + SECURITY_RULE_FUTURE_SKEW_MS, SECURITY_RULE_MAX_EVENTS, SECURITY_RULE_EFFECTIVE_SKEW_MS);
    const unknownRows = await loadUnknownActionEvents(client, tenantId, nowMs - 3_600_000, UNKNOWN_ROWS_LIMIT);
    const effective = new Map<string, number>();
    for (const row of loaded) {
      const id = row.event["event_id"];
      const at = row.event["occurred_at"];
      if (typeof id === "string" && typeof at === "string") effective.set(id, Math.max(Date.parse(at), row.recorded_ms - SECURITY_RULE_EFFECTIVE_SKEW_MS));
    }
    effective.set(event.event_id, Math.max(Date.parse(event.occurred_at), eventRecordedMs - SECURITY_RULE_EFFECTIVE_SKEW_MS));
    const evaluation = evaluateSecurityRules([event, ...loaded.map((l) => l.event), ...unknownRows], nowMs, this.cfg, { effective_ms: effective });
    return evaluation.alerts.filter((a) => a.rule_id === "unknown_event" || a.event_ids.includes(event.event_id));
  }

  /**
   * Flomveien: selve hendelsen lagres IKKE; ÉN deterministisk flom-hendelse per (tenant, scope, vindu) lagres og flom-varselet teller hver undertrykte hendelse. Den undertrykte hendelsens enkeltregler evalueres likevel (A-F3): intensjonene deres
   * (`deny_scope_mismatch`, `elevate_risk`, ...) returneres til produsenten i tillegg til flom-intensjonene, så en hendelse som ikke kunne lagres aldri forblir uten respons.
   */
  private async recordFlood(client: pg.PoolClient, tenantId: string, event: SecurityEvent, nowMs: number, reason: "action_cap" | "tenant_cap" | "high_cap" | "hard_cap"): Promise<TxOutcome> {
    const markerId = securityFloodMarkerId(tenantId, Math.floor(nowMs / this.flood.window_ms), event.scope.kind);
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
    const own = evaluateSecurityRules([event], nowMs, this.cfg).alerts.filter((a) => a.event_ids.includes(event.event_id));
    this.log({ msg: "security_event_flood", reason, action: event.action });
    return {
      status: "flooded",
      suppressed: reason,
      refs: [refOf(outcome)],
      alerts: [outcome.alert],
      intents: canonical([...outcome.alert.minimum_response, ...own.flatMap((a) => a.minimum_response)])
    };
  }

  /** Det vedvarende signalet for høye/kritiske varsler som står fast (gis aldri opp): et `channel_failure`-varsel per scope og time med intensjonen `health_alert`, alvor som det mest alvorlige fastlåste varselet. */
  private stalledCandidate(tenantId: string, group: { scope: "org" | "platform"; count: number; critical: boolean }): SecurityAlertCandidate {
    const scope = storedAlertScope({ scope: group.scope, tenant_id: tenantId });
    const nowIso = new Date(this.clock()).toISOString();
    return {
      rule_id: "channel_failure",
      scope,
      dedupe_key: `channel_failure:stalled:${securityScopeKey(scope)}:${hourBucket(this.clock())}`,
      severity: group.critical ? "critical" : "high",
      first_event_id: SECURITY_ZERO_EVENT_ID,
      count: group.count,
      window: { start: nowIso, end: nowIso },
      minimum_response: ["health_alert"],
      event_ids: []
    };
  }

  private async deliverOne(notification: SecurityAlertNotification, timeoutMs: number): Promise<AlertDeliveryResult> {
    const sink = this.options.sink;
    if (sink === undefined) return { ok: false, code: "no_sink" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("delivery_timeout")), timeoutMs);
    timer.unref?.();
    try {
      // Tidsgrensen AVBRYTER sendingen (signalet gis til sinken, som gir det videre til selve leverandørkallet) i tillegg til at vi slutter å vente: ellers kunne en treg leverandør fullføre etter at vi har meldt «feilet» og gitt en dobbel sending.
      const result = await new Promise<AlertDeliveryResult | "timeout">((resolve, reject) => {
        controller.signal.addEventListener("abort", () => resolve("timeout"), { once: true });
        sink.deliver(notification, { signal: controller.signal }).then(resolve, reject);
      });
      if (result === "timeout") return { ok: false, code: "delivery_timeout" };
      if (typeof result !== "object" || result === null) return { ok: false, code: "delivery_failed" };
      if (result.ok === true) return { ok: true };
      return { ok: false, code: typeof result.code === "string" && SAFE_CODE.test(result.code) ? result.code : "delivery_failed" };
    } catch {
      return { ok: false, code: controller.signal.aborted ? "delivery_timeout" : "delivery_threw" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Leverer varslene som krever melding og ikke er levert (ETTER commit): hvert varsel går gjennom lease/claim, sending og bokføring. */
  private async deliverAll(tenantId: string, alerts: readonly StoredSecurityAlert[], correlationId: string | null, timeoutMs: number): Promise<SecurityDeliverySummary> {
    const summary = NO_DELIVERY();
    for (const alert of alerts) await this.deliverAlert(tenantId, alert, correlationId, timeoutMs, summary);
    summary.intents = deliveryIntents(summary);
    return summary;
  }

  private scheduleBackground(tenantId: string, alerts: readonly StoredSecurityAlert[], correlationId: string, timeoutMs: number): void {
    const task: Promise<void> = this.deliverAll(tenantId, alerts, correlationId, timeoutMs).then(
      () => undefined,
      (err: unknown) => this.log({ msg: "security_alert_background_delivery_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" })
    ).finally(() => {
      this.inflight.delete(task);
    });
    this.inflight.add(task);
  }

  /**
   * ÉN levering: ta leasen (atomisk; ingen lease = en annen har varselet, det er i pause, eller det kan ikke sendes: ingenting skjer), send, og bokfør utfallet. `correlationId` er hendelsens egen når leveringen starter fra `record()`, ellers hentes den fra varselets første hendelse.
   */
  private async deliverAlert(tenantId: string, alert: StoredSecurityAlert, correlationId: string | null | undefined, timeoutMs: number, summary: SecurityDeliverySummary): Promise<void> {
    let claimed: StoredSecurityAlert | null;
    try {
      claimed = await withTenantTransaction(this.options.pool, tenantId, (client) => claimSecurityAlertDelivery(client, tenantId, alert.alert_id, { lease_ms: this.deliveryCfg.lease_ms, max_attempts: this.deliveryCfg.max_attempts, stale_after_ms: this.deliveryCfg.stale_after_ms }));
    } catch (err) {
      summary.failed += 1;
      addCode(summary, "delivery_claim_failed");
      this.log({ msg: "security_alert_claim_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" });
      return;
    }
    if (claimed === null) return;
    const correlation = correlationId !== undefined ? correlationId : await this.correlationFor(tenantId, claimed);
    const notification: SecurityAlertNotification = {
      alert_id: claimed.alert_id,
      scope: storedAlertScope(claimed),
      rule_id: claimed.rule_id,
      severity: claimed.severity,
      intents: claimed.minimum_response,
      correlation_id: correlation,
      occurred_at: claimed.window_end
    };
    const result = await this.deliverOne(notification, timeoutMs);
    await this.bookkeep(tenantId, claimed, result, summary);
  }

  private async correlationFor(tenantId: string, alert: StoredSecurityAlert): Promise<string | null> {
    if (alert.first_event_id === SECURITY_ZERO_EVENT_ID) return null;
    try {
      return await withTenantTransaction(this.options.pool, tenantId, (client) => loadSecurityEventCorrelation(client, tenantId, alert.first_event_id));
    } catch {
      return null;
    }
  }

  /**
   * Bokfører utfallet. Levert: `notified_at` settes. Utsatt (timebudsjettet): kun utsettelsesteller og de-lease, INGEN forsøk og ingen `channel_failure`. Feilet: forsøk telles, pausen settes, og et `channel_failure`-varsel (intensjon
   * `health_alert`) opprettes eller telles opp. Feiler selve bokføringen (databasen), står leasen til den utløper, og varselet sendes på nytt da (minst én gang).
   */
  private async bookkeep(tenantId: string, alert: StoredSecurityAlert, result: AlertDeliveryResult, summary: SecurityDeliverySummary): Promise<void> {
    const deferred = !result.ok && result.code === DEFERRAL_CODE;
    try {
      await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        if (result.ok) {
          await markSecurityAlertNotified(client, tenantId, alert.alert_id);
          return;
        }
        if (deferred) {
          await deferSecurityAlertDelivery(client, tenantId, alert.alert_id, DEFERRAL_CODE);
          return;
        }
        await markSecurityAlertNotifyFailed(client, tenantId, alert.alert_id, result.code, this.deliveryCfg.backoff_cap_minutes);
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
      // Bokholdet feilet (databasen): leasen står til den utløper og varselet sendes da på nytt. Feilen er synlig i loggen (kun kode).
      this.log({ msg: "security_alert_bookkeeping_failed", code: asSecurityStoreError(err).sqlstate ?? "unknown" });
    }
    if (result.ok) {
      summary.attempted += 1;
      summary.delivered += 1;
    } else if (deferred) {
      summary.deferred += 1;
      addCode(summary, result.code);
    } else {
      summary.attempted += 1;
      summary.failed += 1;
      addCode(summary, result.code);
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
