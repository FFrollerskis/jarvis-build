import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  RECOVERY_RATE_DEFAULTS,
  coolingOffSeconds,
  evaluateRecoveryRateLimits,
  hashRecoveryCancelToken,
  isRecoveryKind,
  isStoredId,
  isValidTenantIdInput,
  membershipUsabilityFromWindow,
  newRecoveryCancelToken,
  orgLifecycleCapabilities,
  recoveryAuditPayload,
  recoveryLifetimeSeconds,
  recoverySignalOf,
  renderRecoveryMessage,
  type DeviceTrustSignalSink,
  type RecoveryContactSource,
  type RecoveryInitiationChannel,
  type RecoveryKind,
  type RecoveryNotificationPurpose,
  type RecoveryNotificationRole,
  type RecoveryRateCode,
  type RecoveryRateLimits,
  type RecoveryRecipient,
  type RecoveryRecipientResult,
  type RecoverySignalKind,
  type RecoverySignalSink,
  type RecoveryState,
  type RecoveryVerificationStep
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit, type AuditSubject } from "./audit-writer.ts";
import type { RecoveryNotifier } from "./recovery-notifier.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV6, K5/K8/K9, D-MC-14, §4): RECOVERY-tjenesten (runtime-banen). Starter, varsler, nedkjøler, kansellerer og utløper en recovery; godkjenning og fullføring er ADMIN-banen (`RecoveryAdminService`, ops-CLI): runtime-rollen kan aldri skrive en godkjenning, aktivere succession
 * eller utstede en innrullingsbillett. Alt er DORMANT bak `JARVIS_MC_RECOVERY` (flagget AV: ingen instans og ingen rute). Tilstandsmaskinen håndheves av databasetriggeren (migrasjon 167); denne klassen er den eneste skriveren og følger de samme kantene.
 *
 * FAIL CLOSED: en varsling som ikke kan leveres er ALDRI stille (`blocked_notification`, forløpet går ikke videre); en `recovery_started`-nedgradering som feiler stopper forespørselen FØR noe opprettes; en `notifying`-rad som står igjen (prosessen døde midt i utsendelsen) blokkeres av `tick()`. Ingen svar er et orakel for kontoens
 * eksistens: forespørselen svarer det samme uansett utfall (ruten pakker det; tjenesten gir koden til den som har lov å vite den). Token og kontakt gjengis aldri i logg, revisjon eller signal.
 */

export const RECOVERY_NOTIFY_STALE_MS = 5 * 60_000;
export const RECOVERY_REQUESTED_STALE_MS = 60_000;

export type RecoveryRequestDenial =
  | "input_invalid" | "membership_unusable" | "no_contact" | "already_open" | "signal_failed" | "cooling_off_invalid" | RecoveryRateCode;

export type RecoveryRequestOutcome =
  | { readonly ok: true; readonly recovery_id: string; readonly kind: RecoveryKind; readonly state: RecoveryState }
  | { readonly ok: false; readonly code: RecoveryRequestDenial };

export interface RecoveryRequestInput {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly kind: RecoveryKind;
  readonly via: RecoveryInitiationChannel;
  /** Kildesesjonens id eller IP: hashes sammen med tenanten (`source_ref`); aldri lagret eller logget i klartekst. */
  readonly source?: string | undefined;
}

export interface RecoveryServiceOptions {
  readonly pool: pg.Pool;
  readonly notifier: RecoveryNotifier;
  readonly contacts: RecoveryContactSource;
  /** MC-4a: `recovery_started` nedgraderer subjektets enheter (`limited`). Produksjon: `DeviceTrustService`. */
  readonly trustSignals: DeviceTrustSignalSink;
  readonly signals?: RecoverySignalSink | undefined;
  /** Konfigurert nedkjøling i sekunder (null/udefinert = standard). Gulvet håndheves (kontrakt + database). */
  readonly coolingOffS?: number | null | undefined;
  readonly limits?: RecoveryRateLimits | undefined;
  /** Injisert klokke (ms) for rategrenser og utløp i test. Standard: databasens klokke. */
  readonly clock?: (() => number) | undefined;
}

interface RequestRow {
  recovery_id: string;
  person_id: string;
  kind: RecoveryKind;
  state: RecoveryState;
  initiated_via: RecoveryInitiationChannel;
  requested_at_ms: string | number;
}

const MEMBER_SQL = `SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired, org.lifecycle_state, (org.tenant_id IS NOT NULL) AS has_profile
  FROM person_tenants pt LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id WHERE pt.person_id = $1 AND pt.tenant_id = $2`;
const HAS_CONTACT_SQL = "SELECT 1 FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active' LIMIT 1";
const RATE_SQL = `WITH ref AS (SELECT COALESCE(to_timestamp($6::double precision / 1000.0), clock_timestamp()) AS at)
SELECT (SELECT count(*)::int FROM recovery_requests r, ref WHERE r.tenant_id = $1 AND r.person_id = $2 AND r.requested_at > ref.at - make_interval(secs => $3::int)) AS subject_recent,
       (SELECT count(*)::int FROM recovery_requests r, ref WHERE r.tenant_id = $1 AND r.source_ref = $4 AND r.requested_at > ref.at - make_interval(secs => $5::int)) AS source_recent,
       (SELECT EXTRACT(EPOCH FROM (ref.at - max(r.requested_at)))::double precision FROM recovery_requests r, ref WHERE r.tenant_id = $1 AND r.person_id = $2 GROUP BY ref.at) AS since_last`;
const EXPIRE_CONFIRMATIONS_SQL = "UPDATE action_confirmations SET status = 'expired' WHERE tenant_id = $1 AND person_id = $2 AND status IN ('pending', 'approved') AND consumed_at IS NULL";
const INSERT_REQUEST_SQL = `INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, source_ref, cooling_off_s, expires_at, correlation, last_reason_code, succession_trigger, proof_kind, proof_ref)
  VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8::int), $9, 'requested', $10, $11, $12)`;
const ROW_SQL = "SELECT recovery_id, person_id, kind, state, initiated_via, (EXTRACT(EPOCH FROM requested_at) * 1000)::bigint AS requested_at_ms FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2";
const STEPS_SQL = "ARRAY(SELECT DISTINCT s FROM unnest(verification_steps || $3::text[]) AS s)";

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const newRecoveryId = (): string => `rec-${randomUUID()}`;

export class RecoveryService {
  private readonly limits: RecoveryRateLimits;
  private signalFailures = 0;

  constructor(private readonly options: RecoveryServiceOptions) {
    this.limits = options.limits ?? RECOVERY_RATE_DEFAULTS;
  }

  /** Tellere (kun lesing): feil i signalmottakeren. Ingen av dem har endret en avgjørelse. */
  stats(): { signal_failures: number } {
    return { signal_failures: this.signalFailures };
  }

  private nowMsOrNull(): number | null {
    return this.options.clock === undefined ? null : this.options.clock();
  }

  async emit(kind: RecoverySignalKind, tenantId: string, code: string, extra: { recovery_id?: string; person_id?: string; count?: number } = {}): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    try {
      await sink.emit(recoverySignalOf(kind, tenantId, code, Date.now(), extra));
    } catch {
      this.signalFailures += 1;
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // request
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Starter en recovery: (1) leser medlemskap, kontakt og rategrunnlag (en lesetransaksjon), (2) nedgraderer subjektets enheter (`recovery_started`; feiler det, opprettes INGENTING), (3) utløper ventende bekreftelser og oppretter raden. Varslingen er `advance` (et eget steg, så en forespørsel ikke venter på nettverket).
   * `succession` startes aldri her (kun `SuccessionService`).
   */
  async request(input: RecoveryRequestInput): Promise<RecoveryRequestOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || !isStoredId(input.person_id) || !isRecoveryKind(input.kind) || input.kind === "succession") return { ok: false, code: "input_invalid" };
    return this.createRequest(input, input.kind);
  }

  /**
   * Delt av `request` og `SuccessionService`: samme sjekker, samme trinn; kind-spesifikke krav (succession) er kalleren sitt ansvar FØR dette. Nedkjølingen for en succession velges per start (`extra.cooling_off_s`; null = standard 72 t; gulv 24 t) og er
   * IKKE det samme som den konfigurerte nedkjølingen for vanlig recovery (`JARVIS_MC_RECOVERY_COOLING_OFF_S`, 1 t til 30 døgn): en kort konfigurasjon for vanlig recovery skal aldri gjøre en succession umulig, og aldri forkorte den.
   */
  async createRequest(input: RecoveryRequestInput, kind: RecoveryKind, extra?: { readonly succession?: { readonly trigger: string; readonly proof_kind: string; readonly proof_ref: string }; readonly cooling_off_s?: number | null }): Promise<RecoveryRequestOutcome> {
    const { tenant_id: tenantId, person_id: personId } = input;
    const sourceRef = input.source === undefined || input.source === "" ? null : sha256(`${tenantId}|${input.source}`);
    const cooling = coolingOffSeconds(kind, kind === "succession" ? (extra?.cooling_off_s ?? null) : (this.options.coolingOffS ?? null));
    if (!cooling.ok) return { ok: false, code: "cooling_off_invalid" };

    const checks = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const member = (await client.query(MEMBER_SQL, [personId, tenantId])).rows[0] as { status: string; started: boolean; not_expired: boolean; lifecycle_state: string | null; has_profile: boolean } | undefined;
      const usable = member !== undefined && membershipUsabilityFromWindow(member.status, member.started === true, member.not_expired === true).usable
        && (member.has_profile !== true || orgLifecycleCapabilities(String(member.lifecycle_state)).sessions_allowed);
      const hasContact = (await client.query(HAS_CONTACT_SQL, [tenantId, personId])).rowCount === 1;
      const rate = (await client.query(RATE_SQL, [tenantId, personId, this.limits.per_subject.window_s, sourceRef, this.limits.per_source.window_s, this.nowMsOrNull()])).rows[0] as { subject_recent: number; source_recent: number; since_last: number | null };
      return { usable, hasContact, rate };
    });
    if (!checks.usable) return { ok: false, code: "membership_unusable" };
    // En uautentisert forespørsel krever en AKTIV, testet kontakt: eieren kan da alltid varsles og avbryte. Uten den må recoveryen startes fra en autentisert sesjon eller av operatøren.
    if (input.via === "unauthenticated_web" && !checks.hasContact) return { ok: false, code: "no_contact" };
    const verdict = evaluateRecoveryRateLimits(
      { subject_recent: Number(checks.rate.subject_recent), source_recent: Number(checks.rate.source_recent), seconds_since_last_subject_attempt: checks.rate.since_last === null || checks.rate.since_last === undefined ? null : Number(checks.rate.since_last) },
      this.limits
    );
    if (!verdict.ok) {
      await withTenantTransaction(this.options.pool, tenantId, (client) =>
        writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.rate_limited, decision: "DENY", reason: verdict.code, payload: recoveryAuditPayload({ kind, state: "requested", via: input.via, code: verdict.code }) })
      ).catch(() => undefined);
      await this.emit("recovery_rate_limited", tenantId, verdict.code, { person_id: personId });
      return { ok: false, code: verdict.code };
    }

    const recoveryId = newRecoveryId();
    const correlation = `corr-${randomUUID()}`;
    // (2) Subjektets enheter nedgraderes FØR raden opprettes: feiler det, opprettes ingenting (aldri en åpen recovery uten nedgradering).
    try {
      await this.options.trustSignals.handle({ kind: "recovery_started", tenant_id: tenantId, scope: { kind: "person", person_id: personId }, correlation });
    } catch {
      await this.emit("recovery_blocked_notification", tenantId, "signal_failed", { person_id: personId });
      return { ok: false, code: "signal_failed" };
    }
    try {
      await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        // Ventende (og godkjente, ubrukte) klasse D-bekreftelser for subjektet utløper med en fast årsak: en kompromittert sesjon kan ikke la en gammel godkjenning gå gjennom mens en recovery pågår.
        await client.query(EXPIRE_CONFIRMATIONS_SQL, [tenantId, personId]);
        await client.query(INSERT_REQUEST_SQL, [
          tenantId, recoveryId, personId, kind, input.via, sourceRef, cooling.seconds, recoveryLifetimeSeconds(kind, cooling.seconds), correlation,
          extra?.succession?.trigger ?? null, extra?.succession?.proof_kind ?? null, extra?.succession?.proof_ref ?? null
        ]);
        await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.requested, decision: "ALLOW", reason: "requested", payload: recoveryAuditPayload({ kind, state: "requested", via: input.via, recovery_id: recoveryId }) });
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        await withTenantTransaction(this.options.pool, tenantId, (client) =>
          writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason: "already_open", payload: recoveryAuditPayload({ kind, state: "requested", via: input.via, code: "already_open" }) })
        ).catch(() => undefined);
        await this.emit("recovery_conflict", tenantId, "already_open", { person_id: personId });
        return { ok: false, code: "already_open" };
      }
      throw err;
    }
    await this.emit(kind === "succession" ? "succession_started" : "recovery_started", tenantId, kind === "succession" ? "succession_started" : "recovery_started", { recovery_id: recoveryId, person_id: personId });
    return { ok: true, recovery_id: recoveryId, kind, state: "requested" };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // advance: varsling og nedkjøling
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Løser mottakerne for en recovery: plattformen (påkrevd), subjektets kontakt (valgfri) og de andre org-eierne (valgfri). */
  async plan(tenantId: string, personId: string): Promise<{ platform: RecoveryRecipientResult; subject: RecoveryRecipientResult; owners: readonly RecoveryRecipientResult[] }> {
    const contacts = this.options.contacts;
    const safe = async (read: () => Promise<RecoveryRecipientResult>): Promise<RecoveryRecipientResult> => {
      try {
        return await read();
      } catch {
        return { status: "unavailable", code: "contact_unavailable" };
      }
    };
    const platform = await safe(() => contacts.platform());
    const subject = await safe(() => contacts.forPerson(tenantId, personId, "subject"));
    let owners: readonly RecoveryRecipientResult[];
    try {
      owners = await contacts.orgOwners(tenantId, personId);
    } catch {
      owners = [{ status: "unavailable", code: "contact_unavailable" }];
    }
    return { platform, subject, owners };
  }

  /**
   * Varsler og starter nedkjølingen: `requested -> notifying` (engangs-tokenets hash settes; køen av varsler skrives), utsendelsen, så `cooling_off` (alle levert; databasen setter sluttiden fra sin klokke) eller `blocked_notification` (minst én feilet, eller plattformmottakeren finnes ikke).
   * Idempotent: kun en `requested`-rad flyttes. Tokenet vises KUN i meldingen til subjektets egen kontakt og holdes ellers ikke noe sted.
   */
  async advance(tenantId: string, recoveryId: string): Promise<{ readonly ok: true; readonly state: RecoveryState } | { readonly ok: false; readonly code: "not_found" | "not_requested" }> {
    if (!isValidTenantIdInput(tenantId)) return { ok: false, code: "not_found" };
    const row = await this.load(tenantId, recoveryId);
    if (row === null) return { ok: false, code: "not_found" };
    if (row.state !== "requested") return { ok: false, code: "not_requested" };
    const plan = await this.plan(tenantId, row.person_id);
    const token = newRecoveryCancelToken();
    const tokenHash = hashRecoveryCancelToken(token) as string;
    const purpose: RecoveryNotificationPurpose = row.kind === "succession" ? "succession_requested" : "requested";

    // Køen: platform (påkrevd) først, så subjektet, så org-eierne. `unavailable` er en feilet rad (aldri hoppet over); `none` for subjekt/eiere er ingen rad.
    interface Planned { role: RecoveryNotificationRole; result: RecoveryRecipientResult }
    const planned: Planned[] = [];
    if (plan.platform.status === "found") planned.push({ role: "platform", result: plan.platform });
    if (plan.subject.status !== "none") planned.push({ role: "subject", result: plan.subject });
    for (const owner of plan.owners) if (owner.status !== "none") planned.push({ role: "org_owner", result: owner });
    const platformKind = plan.platform.status === "found" ? plan.platform.recipient.kind : "sms";

    const claimed = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        "UPDATE recovery_requests SET state = 'notifying', cancel_token_hash = $3, last_reason_code = 'notifications_queued' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'requested'",
        [tenantId, recoveryId, tokenHash]
      );
      if ((moved.rowCount ?? 0) !== 1) return false;
      let seq = 0;
      for (const item of planned) {
        seq += 1;
        const recipient = item.result.status === "found" ? item.result.recipient : null;
        await client.query(
          "INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, contact_ref, channel_kind, purpose) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [tenantId, recoveryId, seq, item.role, recipient?.contact_id ?? null, recipient?.kind ?? platformKind, purpose]
        );
      }
      return true;
    });
    if (!claimed) return { ok: false, code: "not_requested" };

    if (plan.platform.status !== "found") {
      // Plattformmottakeren er påkrevd: uten den finnes ingen uavhengig varsling. Aldri stille.
      return this.block(tenantId, recoveryId, row, plan.platform.status === "none" ? "no_recipient" : "notification_failed");
    }

    const occurredAt = new Date().toISOString();
    const delivered: RecoveryNotificationRole[] = [];
    let failed = 0;
    let seq = 0;
    for (const item of planned) {
      seq += 1;
      let outcome: string | null = null;
      if (item.result.status !== "found") {
        outcome = item.result.status === "unavailable" ? sanitizeCode(item.result.code) : "no_recipient";
      } else {
        let text: string;
        try {
          text = renderRecoveryMessage({
            purpose, role: item.role, kind: row.kind, recovery_id: recoveryId, tenant_id: tenantId, occurred_at: occurredAt, ...(item.role === "subject" ? { cancel_token: token } : {})
          });
        } catch {
          outcome = "message_invalid";
          text = "";
        }
        if (outcome === null) {
          const result = await this.options.notifier.deliver(item.result.recipient as RecoveryRecipient, text);
          outcome = result.ok ? null : result.code;
        }
      }
      if (outcome === null) delivered.push(item.role);
      else failed += 1;
      await withTenantTransaction(this.options.pool, tenantId, (client) =>
        client.query("UPDATE recovery_notifications SET state = $4, outcome_code = $5 WHERE tenant_id = $1 AND recovery_id = $2 AND seq = $3 AND state = 'queued'", [tenantId, recoveryId, seq, outcome === null ? "sent" : "failed", outcome])
      );
    }
    if (failed > 0 || delivered.length === 0) return this.block(tenantId, recoveryId, row, "notification_failed");
    const steps: RecoveryVerificationStep[] = ["platform_notified", ...(delivered.includes("org_owner") ? (["org_owner_notified"] as const) : []), ...(delivered.includes("subject") ? (["subject_contact_notified"] as const) : [])];
    return withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        `UPDATE recovery_requests SET state = 'cooling_off', verification_steps = ${STEPS_SQL}, last_reason_code = 'notifications_delivered' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'`,
        [tenantId, recoveryId, steps]
      );
      if ((moved.rowCount ?? 0) !== 1) return { ok: false as const, code: "not_requested" as const };
      const subject: AuditSubject = { tenant_id: tenantId, person_id: row.person_id };
      await writeAudit(client, subject, { type: RECOVERY_AUDIT_TYPES.notified, decision: "ALLOW", reason: "notifications_delivered", payload: { ...recoveryAuditPayload({ kind: row.kind, state: "cooling_off", recovery_id: recoveryId, steps }), sent: delivered.length } });
      await writeAudit(client, subject, { type: RECOVERY_AUDIT_TYPES.cooling_off, decision: "ALLOW", reason: "notifications_delivered", payload: recoveryAuditPayload({ kind: row.kind, state: "cooling_off", recovery_id: recoveryId, steps }) });
      return { ok: true as const, state: "cooling_off" as const };
    });
  }

  private async block(tenantId: string, recoveryId: string, row: RequestRow, reason: "no_recipient" | "notification_failed") {
    await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query("UPDATE recovery_requests SET state = 'blocked_notification', last_reason_code = $3 WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'", [tenantId, recoveryId, reason]);
      if ((moved.rowCount ?? 0) === 1) {
        await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason, payload: recoveryAuditPayload({ kind: row.kind, state: "blocked_notification", code: reason, recovery_id: recoveryId }) });
      }
    });
    await this.emit("recovery_blocked_notification", tenantId, reason, { recovery_id: recoveryId, person_id: row.person_id });
    return { ok: true as const, state: "blocked_notification" as const };
  }

  /** `request` + `advance` (CLI og test). */
  async requestAndAdvance(input: RecoveryRequestInput): Promise<RecoveryRequestOutcome> {
    const out = await this.request(input);
    if (!out.ok) return out;
    const advanced = await this.advance(input.tenant_id, out.recovery_id);
    return { ok: true, recovery_id: out.recovery_id, kind: out.kind, state: advanced.ok ? advanced.state : out.state };
  }

  private async load(tenantId: string, recoveryId: string): Promise<RequestRow | null> {
    return withTenantTransaction(this.options.pool, tenantId, async (client) => ((await client.query(ROW_SQL, [tenantId, recoveryId])).rows[0] as RequestRow | undefined) ?? null);
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // avbrudd
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Subjektet selv (verifisert økt fra en annen betrodd enhet) avbryter sin åpne recovery. `reason` er en fast kode. */
  async cancelBySubject(identity: { readonly tenant_id: string; readonly person_id: string }, recoveryId: string): Promise<{ readonly ok: boolean }> {
    return this.cancelWhere(identity.tenant_id, "recovery_id = $2 AND person_id = $3", [recoveryId, identity.person_id], "cancelled_by_subject");
  }

  /**
   * Avbrudd med engangs-token (varselet til subjektets kontakt). Tokenet sammenlignes som SHA-256 i databasen; et brukt token, et feil token og en ikke-åpen recovery gir det SAMME svaret (`ok: false`, ingen orakel). Tokenet er brukt opp ved første vellykkede avbrudd
   * (`cancel_token_used_at`), så et replay finner ingen åpen rad.
   */
  async cancelWithToken(input: { readonly tenant_id: string; readonly recovery_id: string; readonly token: unknown }): Promise<{ readonly ok: boolean }> {
    const hash = hashRecoveryCancelToken(input.token);
    if (hash === null || !isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string" || !/^rec-[0-9a-f-]{36}$/.test(input.recovery_id)) return { ok: false };
    return this.cancelWhere(input.tenant_id, "recovery_id = $2 AND cancel_token_hash = $3 AND cancel_token_used_at IS NULL", [input.recovery_id, hash], "cancelled_by_token", true);
  }

  private async cancelWhere(tenantId: string, where: string, params: readonly unknown[], reason: "cancelled_by_subject" | "cancelled_by_token", markTokenUsed = false): Promise<{ ok: boolean }> {
    if (!isValidTenantIdInput(tenantId)) return { ok: false };
    const cancelled = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const result = await client.query(
        `UPDATE recovery_requests SET state = 'cancelled', last_reason_code = '${reason}'${markTokenUsed ? ", cancel_token_used_at = clock_timestamp()" : ""}
          WHERE tenant_id = $1 AND ${where} AND state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')
          RETURNING recovery_id, person_id, kind`,
        [tenantId, ...params]
      );
      const row = result.rows[0] as { recovery_id: string; person_id: string; kind: RecoveryKind } | undefined;
      if (row === undefined) return null;
      await writeAudit(client, { tenant_id: tenantId, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "ALLOW", reason, payload: recoveryAuditPayload({ kind: row.kind, state: "cancelled", code: reason, recovery_id: row.recovery_id }) });
      return row;
    });
    if (cancelled === null) return { ok: false };
    await this.emit("recovery_cancelled", tenantId, reason, { recovery_id: cancelled.recovery_id, person_id: cancelled.person_id });
    await this.notifyEvent(tenantId, cancelled.recovery_id, cancelled.person_id, cancelled.kind, "cancelled");
    return { ok: true };
  }

  /** Varsler om en hendelse (avbrutt, godkjent, fullført) til plattformen og org-eierne (og subjektet). Best effort: en feil her endrer aldri tilstanden, men er synlig (en feilet rad og revisjon). Aldri et token. */
  async notifyEvent(tenantId: string, recoveryId: string, personId: string, kind: RecoveryKind, purpose: RecoveryNotificationPurpose): Promise<void> {
    try {
      const plan = await this.plan(tenantId, personId);
      const targets: Array<{ role: RecoveryNotificationRole; result: RecoveryRecipientResult }> = [];
      if (plan.platform.status === "found") targets.push({ role: "platform", result: plan.platform });
      if (plan.subject.status === "found") targets.push({ role: "subject", result: plan.subject });
      for (const owner of plan.owners) if (owner.status === "found") targets.push({ role: "org_owner", result: owner });
      const occurredAt = new Date().toISOString();
      let sent = 0;
      let failed = 0;
      for (const target of targets) {
        if (target.result.status !== "found") continue;
        const result = await this.options.notifier.deliver(target.result.recipient, renderRecoveryMessage({ purpose, role: target.role, kind, recovery_id: recoveryId, tenant_id: tenantId, occurred_at: occurredAt }));
        if (result.ok) sent += 1;
        else failed += 1;
      }
      await withTenantTransaction(this.options.pool, tenantId, (client) =>
        writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.notified, decision: failed === 0 ? "ALLOW" : "DENY", reason: failed === 0 ? "notifications_delivered" : "notification_failed", payload: { ...recoveryAuditPayload({ kind, state: "unknown", recovery_id: recoveryId }), purpose, sent, failed } })
      );
    } catch {
      // Best effort: en feil her er aldri en grunn til å endre en tilstand som allerede er skrevet.
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // tick
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Fremdriften som ikke utløses av en forespørsel (kjøres av en periodisk jobb, ca. hvert minutt; idempotent og trygg å kjøre parallelt): (1) en `requested`-rad som står (prosessen døde før varslingen) varsles, (2) en `notifying`-rad eldre enn 5 min blokkeres (utfallet av utsendelsen er ukjent: aldri stille),
   * (3) en `cooling_off`-rad hvis nedkjøling er utløpt (databasens klokke) går til `awaiting_approval`, (4) en åpen rad hvis levetid er utløpt blir `expired`. Tenantene kommer fra katalogen (`jarvis_list_all_tenant_ids`); hver tenant behandles i sin egen transaksjon (RLS).
   */
  async tick(): Promise<{ readonly advanced: number; readonly blocked: number; readonly awaiting_approval: number; readonly expired: number; readonly tenants: number }> {
    const catalog = await this.options.pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [1000]);
    const summary = { advanced: 0, blocked: 0, awaiting_approval: 0, expired: 0, tenants: catalog.rows.length };
    for (const { tenant_id: tenantId } of catalog.rows) {
      const work = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
        const pending = (await client.query(
          `SELECT recovery_id, person_id, kind, state, (EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::bigint AS idle_ms, (cooling_off_until IS NOT NULL AND cooling_off_until <= clock_timestamp()) AS cooled, (expires_at <= clock_timestamp()) AS lapsed
             FROM recovery_requests WHERE tenant_id = $1 AND state IN ('requested', 'notifying', 'cooling_off') ORDER BY requested_at LIMIT 200`, [tenantId]
        )).rows as Array<{ recovery_id: string; person_id: string; kind: RecoveryKind; state: RecoveryState; idle_ms: string | number; cooled: boolean; lapsed: boolean }>;
        const approvalPending = (await client.query(
          "SELECT recovery_id, person_id, kind, state FROM recovery_requests WHERE tenant_id = $1 AND state IN ('awaiting_approval', 'approved') AND expires_at <= clock_timestamp() LIMIT 200", [tenantId]
        )).rows as Array<{ recovery_id: string; person_id: string; kind: RecoveryKind; state: RecoveryState }>;
        return { pending, approvalPending };
      });
      for (const item of work.approvalPending) if (await this.expireRow(tenantId, item.recovery_id, item.person_id, item.kind)) summary.expired += 1;
      for (const item of work.pending) {
        if (item.lapsed) {
          if (await this.expireRow(tenantId, item.recovery_id, item.person_id, item.kind)) summary.expired += 1;
        } else if (item.state === "requested" && Number(item.idle_ms) >= RECOVERY_REQUESTED_STALE_MS) {
          await this.advance(tenantId, item.recovery_id).catch(() => undefined);
          summary.advanced += 1;
        } else if (item.state === "notifying" && Number(item.idle_ms) >= RECOVERY_NOTIFY_STALE_MS) {
          const blocked = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
            const moved = await client.query("UPDATE recovery_requests SET state = 'blocked_notification', last_reason_code = 'notification_failed' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'notifying'", [tenantId, item.recovery_id]);
            if ((moved.rowCount ?? 0) !== 1) return false;
            await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason: "notification_failed", payload: recoveryAuditPayload({ kind: item.kind, state: "blocked_notification", code: "notification_failed", recovery_id: item.recovery_id }) });
            return true;
          });
          if (blocked) {
            summary.blocked += 1;
            await this.emit("recovery_blocked_notification", tenantId, "notification_failed", { recovery_id: item.recovery_id, person_id: item.person_id });
          }
        } else if (item.state === "cooling_off" && item.cooled) {
          const moved = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
            const result = await client.query(
              `UPDATE recovery_requests SET state = 'awaiting_approval', verification_steps = ${STEPS_SQL}, last_reason_code = 'cooling_off_elapsed'
                WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'cooling_off' AND cooling_off_until <= clock_timestamp()`,
              [tenantId, item.recovery_id, ["cooling_off_elapsed"]]
            );
            if ((result.rowCount ?? 0) !== 1) return false;
            await writeAudit(client, { tenant_id: tenantId, person_id: item.person_id }, { type: RECOVERY_AUDIT_TYPES.awaiting_approval, decision: "ALLOW", reason: "cooling_off_elapsed", payload: recoveryAuditPayload({ kind: item.kind, state: "awaiting_approval", recovery_id: item.recovery_id }) });
            return true;
          });
          if (moved) summary.awaiting_approval += 1;
        }
      }
    }
    return summary;
  }

  private async expireRow(tenantId: string, recoveryId: string, personId: string, kind: RecoveryKind): Promise<boolean> {
    const expired = await withTenantTransaction(this.options.pool, tenantId, async (client) => {
      const moved = await client.query(
        "UPDATE recovery_requests SET state = 'expired', last_reason_code = 'expired' WHERE tenant_id = $1 AND recovery_id = $2 AND state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved') AND expires_at <= clock_timestamp()",
        [tenantId, recoveryId]
      );
      if ((moved.rowCount ?? 0) !== 1) return false;
      await writeAudit(client, { tenant_id: tenantId, person_id: personId }, { type: RECOVERY_AUDIT_TYPES.expired, decision: "ALLOW", reason: "expired", payload: recoveryAuditPayload({ kind, state: "expired", code: "expired", recovery_id: recoveryId }) });
      return true;
    });
    if (expired) await this.emit("recovery_expired", tenantId, "expired", { recovery_id: recoveryId, person_id: personId });
    return expired;
  }
}

/** En kode fra en kilde (kontaktfeil) i lukket form for `outcome_code` (`^[a-z][a-z0-9_]{1,60}$`); alt annet er `notification_failed`. */
function sanitizeCode(code: unknown): string {
  return typeof code === "string" && /^[a-z][a-z0-9_]{1,60}$/.test(code) ? code : "notification_failed";
}
