import type { SecurityActor, SecurityAlertReasonCode, SecurityEvent } from "@jarvis/contracts";
import {
  SecurityEventRecorder, type AlertDeliveryResult, type AlertSink, type SecurityAlertNotification, type SecurityAlertTriageAuthority, type SecurityDeliverySummary, type SecurityRecordResult
} from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./dx1-db.ts";

/** Beviset testautoriteten godtar for en person (`proof:<ref>`): den enkleste mulige «verifiserte eierbevis»-erstatningen i tester. */
export const ownerProofFor = (actor: Pick<SecurityActor, "ref">): string => `proof:${actor.ref}`;
/** En injisert godkjenner: godtar kun et bevis som tilhører aktøren (`proof:<ref>`), og svarer med personen beviset gjelder. Alt annet er en nekt. */
export const testTriageAuthority: SecurityAlertTriageAuthority = Object.freeze<SecurityAlertTriageAuthority>({
  authorize: (request) => (request.proof === ownerProofFor(request.actor) ? { allow: true as const, person_ref: request.actor.ref } : { allow: false as const, code: "bad_proof" })
});

/**
 * WP-MC13a: felles rigg for DB-testene mot Security Event Plane (ekte embedded Postgres 16, runtime-rollen). Ingen produksjonskode: kun hjelpere for tenants, hendelser, en styrbar sink og en recorder-innpakning som binder tenanten fra hendelsen
 * (slik en produsent i en tenant-transaksjon ville gjort).
 */

/** Leverandørtekst en usikker feilkode bærer (aldri tall som ligner et telefonnummer: repoet er offentlig). Testene kontrollerer at den aldri havner i databasen. */
export const UNSAFE_VENDOR_MARKER = ["hemmelig", "verdi", "fra", "kanalen"].join("-");

export interface RigSinkOptions {
  mode?: "ok" | "fail" | "throw" | "hang" | "rate_limited" | "unsafe_code";
  /** Latens i ms før svar (reell tid). */
  delayMs?: number;
}

/** En styrbar AlertSink: teller kall, husker avbruddssignalene og kan holdes igjen av en port (`gate`), slik at samtidighet testes uten klokkeavhengighet. */
export class FakeSink implements AlertSink {
  calls: SecurityAlertNotification[] = [];
  signals: Array<AbortSignal | undefined> = [];
  mode: NonNullable<RigSinkOptions["mode"]> = "ok";
  delayMs = 0;
  /** Når satt: `deliver` venter til porten slippes (`releaseGate()`). */
  gate: Promise<void> | undefined;
  private release: (() => void) | undefined;
  /** Kalles ved hvert `deliver` (før svar). */
  onDeliver: ((n: SecurityAlertNotification) => Promise<void> | void) | undefined;
  constructor(options: RigSinkOptions = {}) {
    if (options.mode !== undefined) this.mode = options.mode;
    if (options.delayMs !== undefined) this.delayMs = options.delayMs;
  }
  holdGate(): void {
    this.gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }
  releaseGate(): void {
    this.release?.();
    this.gate = undefined;
  }
  async deliver(n: SecurityAlertNotification, options?: { signal?: AbortSignal }): Promise<AlertDeliveryResult> {
    this.calls.push(n);
    this.signals.push(options?.signal);
    if (this.onDeliver !== undefined) await this.onDeliver(n);
    if (this.gate !== undefined) await this.gate;
    if (this.delayMs > 0) await new Promise<void>((r) => setTimeout(r, this.delayMs));
    if (this.mode === "throw") throw new Error("kanalen kastet: hemmelig-verdi-som-aldri-skal-lekke");
    if (this.mode === "hang") return new Promise<AlertDeliveryResult>(() => undefined);
    if (this.mode === "fail") return { ok: false, code: "channel_send_failed" };
    if (this.mode === "rate_limited") return { ok: false, code: "delivery_rate_limited" };
    if (this.mode === "unsafe_code") return { ok: false, code: `Kanalen sa: ${UNSAFE_VENDOR_MARKER} er ugyldig` };
    return { ok: true };
  }
  perAlert(alertId: string): number {
    return this.calls.filter((c) => c.alert_id === alertId).length;
  }
}

type RecorderConstructorOptions = ConstructorParameters<typeof SecurityEventRecorder>[0];
/** Alle valg er valgfrie og kan settes til `undefined` med vilje (f.eks. «ingen systemtenant»). */
export type RigRecorderOptions = { [K in keyof RecorderConstructorOptions]?: RecorderConstructorOptions[K] | undefined };

/** Innpakning: `record(event)` binder tenanten fra hendelsen (org: scope.tenant_id; plattform: systemtenanten), og leverer innebygd (`inline`) med mindre noe annet er bedt om. */
export interface RigRecorder {
  raw: SecurityEventRecorder;
  record(event: unknown, over?: { boundTenantId?: string; delivery?: "deferred" | "inline"; deliveryTimeoutMs?: number }): Promise<SecurityRecordResult>;
  dispatchPending: SecurityEventRecorder["dispatchPending"];
  flushDeliveries(): Promise<void>;
  /** `proof` utelatt: `proof:<ref>` (den injiserte testautoriteten godtar det). */
  acknowledgeAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof?: unknown): ReturnType<SecurityEventRecorder["acknowledgeAlert"]>;
  resolveAlert(tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode, proof?: unknown): ReturnType<SecurityEventRecorder["resolveAlert"]>;
}

export interface Mc13aRig {
  db: Dx1Db;
  systemTenant: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  freshTenant(): Promise<string>;
  uuid(): string;
  evt(tenant: string, over?: Partial<SecurityEvent>, ageMs?: number): SecurityEvent;
  make(sink?: AlertSink | null, extra?: RigRecorderOptions): RigRecorder;
  rows(text: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  count(table: string, tenant: string, where?: string): Promise<number>;
  recorded(r: SecurityRecordResult): Extract<SecurityRecordResult, { event_id: string }>;
  /** Gjør alle ikke-leverte varsler i tenanten klare for nytt forsøk (løser lease og pause). */
  makeDue(tenant: string, alertId?: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Venter til betingelsen er sann (poller), eller feiler med en kort melding. */
  waitFor(label: string, condition: () => Promise<boolean> | boolean, timeoutMs?: number): Promise<void>;
  /** Venter til vi er trygt inne i en terskel-bøtte (en bøtte-grense gir to varsler ved design). */
  safeBucket(windowMs: number, marginMs?: number): Promise<void>;
}

/** `uuidPrefix`: 4 hex-sifre som skiller filene fra hverandre (hver fil har egen database, men id-ene skal være lesbare). */
export function createMc13aRig(dbPrefix: string, uuidPrefix: string): Mc13aRig {
  let db: Dx1Db | undefined;
  let tenantSeq = 0;
  let seq = 0;
  const systemTenant = `t-${dbPrefix}-sys`;
  const need = (): Dx1Db => {
    if (db === undefined) throw new Error("rig_not_started");
    return db;
  };
  const rig: Mc13aRig = {
    get db(): Dx1Db {
      return need();
    },
    systemTenant,
    async start(): Promise<void> {
      db = await startDx1Db(dbPrefix);
      await seedDx1Tenants(db.adminPool, [{ tenant_id: systemTenant, person_id: `p-${dbPrefix}-sys` }]);
    },
    async stop(): Promise<void> {
      await db?.stop();
    },
    async freshTenant(): Promise<string> {
      tenantSeq += 1;
      const id = `t-${dbPrefix}-f${tenantSeq}`;
      await seedDx1Tenants(need().adminPool, [{ tenant_id: id, person_id: `p-${id}` }]);
      return id;
    },
    uuid(): string {
      seq += 1;
      return `00000000-0000-4000-${uuidPrefix}-${String(seq).padStart(12, "0")}`;
    },
    evt(tenant, over = {}, ageMs = 1_000): SecurityEvent {
      const id = rig.uuid();
      return {
        schema_version: 1,
        event_id: id,
        scope: { kind: "org", tenant_id: tenant },
        actor: { kind: "person", ref: "p-1" },
        action: "class_d.deny",
        risk: "low",
        reason: "policy_denied",
        source: "policy_gateway",
        occurred_at: new Date(Date.now() - ageMs).toISOString(),
        correlation_id: `corr-${seq}`,
        ...over
      };
    },
    make(sink = new FakeSink(), extra = {}): RigRecorder {
      const raw = new SecurityEventRecorder({ pool: need().appPool, ...(sink === null ? {} : { sink }), platformTenantId: systemTenant, triageAuthority: testTriageAuthority, log: () => undefined, ...extra } as ConstructorParameters<typeof SecurityEventRecorder>[0]);
      const tenantOf = (event: unknown): string => {
        const scope = (event as { scope?: { kind?: string; tenant_id?: string } } | null)?.scope;
        return scope?.kind === "org" && typeof scope.tenant_id === "string" ? scope.tenant_id : systemTenant;
      };
      return {
        raw,
        record: (event, over = {}) => raw.record(event, { boundTenantId: tenantOf(event), delivery: "inline", ...over }),
        dispatchPending: (options) => raw.dispatchPending(options),
        flushDeliveries: () => raw.flushDeliveries(),
        acknowledgeAlert: (tenantId, alertId, actor, reason, proof = ownerProofFor(actor)) => raw.acknowledgeAlert(tenantId, alertId, actor, reason, proof),
        resolveAlert: (tenantId, alertId, actor, reason, proof = ownerProofFor(actor)) => raw.resolveAlert(tenantId, alertId, actor, reason, proof)
      };
    },
    async rows(text, params = []): Promise<Record<string, unknown>[]> {
      return (await need().adminPool.query(text, params)).rows as Record<string, unknown>[];
    },
    async count(table, tenant, where = "true"): Promise<number> {
      return Number((await rig.rows(`SELECT count(*)::int AS c FROM ${table} WHERE tenant_id = $1 AND ${where}`, [tenant]))[0]!["c"]);
    },
    recorded(r): Extract<SecurityRecordResult, { event_id: string }> {
      if (r.status === "disabled") throw new Error("disabled");
      return r;
    },
    async makeDue(tenant, alertId): Promise<void> {
      const columns = (await rig.rows("SELECT column_name FROM information_schema.columns WHERE table_name = 'security_alerts'")).map((r) => String(r["column_name"]));
      const sets = ["notify_last_attempt_at = CASE WHEN notify_last_attempt_at IS NULL THEN NULL ELSE now() - interval '5 hours' END"];
      if (columns.includes("notify_lease_until")) sets.push("notify_lease_until = NULL");
      if (columns.includes("notify_next_attempt_at")) sets.push("notify_next_attempt_at = NULL");
      await need().adminPool.query(`UPDATE security_alerts SET ${sets.join(", ")} WHERE tenant_id = $1 AND notified_at IS NULL AND ($2::text IS NULL OR alert_id = $2)`, [tenant, alertId ?? null]);
    },
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    async waitFor(label, condition, timeoutMs = 20_000): Promise<void> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await condition()) return;
        await rig.sleep(25);
      }
      throw new Error(`waitFor_timeout:${label}`);
    },
    async safeBucket(windowMs, marginMs = 60_000): Promise<void> {
      const into = Date.now() % windowMs;
      if (into > windowMs - marginMs) await rig.sleep(windowMs - into + 500);
    }
  };
  return rig;
}

/** Forventet leveringssammenfatning med overstyringer (alle tellere 0, ingen koder, ingen intensjoner). */
export const summary = (over: Partial<SecurityDeliverySummary> = {}): SecurityDeliverySummary => ({ attempted: 0, delivered: 0, failed: 0, deferred: 0, abandoned: 0, stalled: 0, scheduled: 0, codes: [], intents: [], ...over });
