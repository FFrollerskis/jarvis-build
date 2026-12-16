import { createHash, randomUUID, verify as cryptoVerify } from "node:crypto";
import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  SignedRecoveryApprovalSchema,
  approvalsNeeded,
  evaluateRecoveryApproval,
  isStoredId,
  isValidTenantIdInput,
  membershipUsabilityFromWindow,
  orgLifecycleCapabilities,
  recoveryApprovalPayloadOf,
  recoveryApprovalSigningBytes,
  recoveryAuditPayload,
  recoverySignalOf,
  recoveryTicketDeviceKindAllowed,
  type DeviceTrustPolicy,
  type EnrollableDeviceKind,
  type IdentityRecoveryPort,
  type RecoveryApprovalDenialCode,
  type RecoveryApproverRecheckCode,
  type RecoveryCompletionAction,
  type RecoveryKind,
  type RecoverySignalKind,
  type RecoverySignalSink,
  type RecoveryState,
  type RecoveryVerificationStep
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { assertEd25519PublicKeyPem, fingerprintPem } from "./device-service.ts";
import { createEnrollmentTicket } from "./device-enrollment-service.ts";
import { DEVICE_SQL, ROLE_SQL, recheckStoredApproval, type DeviceRow, type RoleFacts } from "./recovery-approver-facts.ts";
import type { RecoveryService } from "./recovery-service.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV6, K5 v, K7): ADMIN-banen for recovery (ops-CLI på NAS; aldri montert i api eller worker). Her tas godkjenningen (signert av en org-eier, eller av plattformeierens operatør-CLI), og her fullføres recoveryen: den utsteder en innrullingsbillett via
 * den EKSISTERENDE `createEnrollmentTicket` (admin-pool; aldri en ny nøkkelsti) og/eller ber IdP-porten om en passnøkkel-tilbakestilling (EXTERNAL; kun port + fake). Runtime-rollen har KUN SELECT på godkjenninger: en kompromittert api/worker kan hverken forfalske en godkjenning eller fullføre en recovery.
 *
 * FAIL CLOSED: en godkjenning telles kun etter fullstendig verifisering (`evaluateRecoveryApproval`: rolle, enhet, tillit, signatur, tid; alt i ÉN transaksjon med radlås, så en tilbakekalling ikke kan smette inn); databasen håndhever i tillegg tilstand, selv-godkjenning og custodian-regler. En fullføring som feiler (billett, IdP,
 * endret medlemskap) etterlater recoveryen `approved` (kan prøves igjen eller avbrytes), og billettens hemmelighet vises KUN i svaret til kalleren (CLI-en skriver den ÉN gang); den lagres og logges aldri.
 */

export type RecordApprovalOutcome =
  | { readonly ok: true; readonly decision: "approve" | "deny"; readonly state: RecoveryState; readonly approvals: number }
  | { readonly ok: false; readonly code: RecoveryApprovalDenialCode | "not_found" | "expired" | "already_recorded" | "rejected_by_database" };

export type OperatorOutcome = { readonly ok: true; readonly state: RecoveryState } | { readonly ok: false; readonly code: "not_found" | "not_open" | "operator_not_allowed" | "already_recorded" | "rejected_by_database" };

export type CompleteOutcome =
  | { readonly ok: true; readonly action: RecoveryCompletionAction; readonly ticket?: { readonly secret: string; readonly expires_at: Date } }
  | { readonly ok: false; readonly code: "not_found" | "not_approved" | "wrong_kind" | "expired" | "membership_changed" | RecoveryApproverRecheckCode | "ticket_failed" | "idp_unavailable" | "idp_failed" | "device_kind_required" | "device_kind_not_allowed" | "busy" | "rejected_by_database" };

/** Hvor lenge IdP-porten får svare under en fullføring (standard 10 s): en port som henger skal ikke holde radlåsen og `FOR SHARE`-låsene for evig. */
export const RECOVERY_IDP_TIMEOUT_MS = 10_000;

export interface RecoveryAdminServiceOptions {
  /** ADMIN-poolen (kun ops-CLI). Skriver godkjenninger og fullfører. */
  readonly adminPool: pg.Pool;
  /** Runtime-tjenesten brukes kun til varsler og signaler (`notifyEvent`, `emit`); aldri til tilstandsendringer her. */
  readonly runtime?: RecoveryService | undefined;
  readonly identity: IdentityRecoveryPort;
  readonly signals?: RecoverySignalSink | undefined;
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
  /** Millisekunder siden epoke (godkjenningens tidsvindu). Injiserbar for test. */
  readonly clock?: (() => number) | undefined;
  /** Hvor lenge en fullføring venter på radlåsen til en annen fullføring før den gir `busy` (standard 10 000 ms). */
  readonly lockTimeoutMs?: number | undefined;
  /** Hvor lenge en fullføring venter på IdP-porten før den gir `idp_unavailable` og slipper låsene (standard `RECOVERY_IDP_TIMEOUT_MS`). Injiserbar for test. */
  readonly idpTimeoutMs?: number | undefined;
}

interface TargetRow {
  tenant_id: string;
  recovery_id: string;
  person_id: string;
  kind: RecoveryKind;
  state: RecoveryState;
  verification_steps: RecoveryVerificationStep[];
  /** Levetiden (`expires_at`) er passert på DATABASENS klokke (fiks-runde 2, B-L1): en slik forespørsel kan ikke lenger godkjennes eller fullføres, kun utløpe (sveipet). */
  lapsed: boolean;
}

const TARGET_SQL = "SELECT tenant_id, recovery_id, person_id, kind, state, verification_steps, (expires_at <= clock_timestamp()) AS lapsed FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 FOR UPDATE";
// Tidsløpet mot tilbakekalling og endret rolle (fullføring): en godkjenning teller KUN så lenge godkjenneren FORTSATT har rollen og enheten fortsatt finnes, er den samme nøkkelen, ikke er tilbakekalt og fortsatt er tillitsfull (`recheckRecoveryApprover`; operatørens egen NAS-godkjenning har
// ingen rolle eller enhet og teller alltid). Alle radene som avgjør dette leses med `FOR SHARE` i fullføringens transaksjon, så en samtidig nedgradering venter til fullføringen er ferdig (da skjedde den ETTER fullføringen).
const APPROVALS_SQL = "SELECT approver_kind, approver_ref, approver_key_fingerprint, approving_device_id FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2 AND decision = 'approve' ORDER BY decided_at, approval_id";
const COUNT_SQL = `SELECT count(*) FILTER (WHERE decision = 'approve')::int AS approve, count(*) FILTER (WHERE decision = 'deny')::int AS deny FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2`;
const MEMBER_SQL = `SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired, org.lifecycle_state, (org.tenant_id IS NOT NULL) AS has_profile
  FROM person_tenants pt LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id WHERE pt.person_id = $1 AND pt.tenant_id = $2`;
const STEPS_SQL = "ARRAY(SELECT DISTINCT s FROM unnest(verification_steps || $3::text[]) AS s)";
const OPEN_STATES = "('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')";

const sha256 = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");

export class RecoveryAdminService {
  private signalFailures = 0;

  constructor(private readonly options: RecoveryAdminServiceOptions) {}

  stats(): { signal_failures: number } {
    return { signal_failures: this.signalFailures };
  }

  private async emit(kind: RecoverySignalKind, tenantId: string, code: string, extra: { recovery_id?: string; person_id?: string; count?: number } = {}): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    try {
      await sink.emit(recoverySignalOf(kind, tenantId, code, Date.now(), extra));
    } catch {
      this.signalFailures += 1;
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // signert godkjenning
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Verifiserer en signert godkjenning mot DATABASEN (alt i én transaksjon: recovery-raden låses, enheten leses med `FOR SHARE`) og skriver raden i `recovery_approvals`. En avslagsbeslutning avslutter recoveryen (`denied_by_owner`); en godkjenning flytter den til `approved` når nok
   * (1 for en vanlig recovery, 2 distinkte custodians for succession) er registrert. Én godkjenning per person og per nøkkel (unike indekser); en gjentakelse gir `already_recorded`.
   */
  async recordApproval(input: { readonly tenant_id: string; readonly recovery_id: string; readonly approval: unknown }): Promise<RecordApprovalOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string") return { ok: false, code: "not_found" };
    const parsed = SignedRecoveryApprovalSchema.safeParse(input.approval);
    if (!parsed.success) return { ok: false, code: "payload_invalid" };
    const approval = parsed.data;
    const nowMs = this.options.clock?.() ?? Date.now();
    let outcome: RecordApprovalOutcome;
    let personId = "";
    let kind: RecoveryKind = "lost_device";
    try {
      outcome = await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
        const target = (await client.query(TARGET_SQL, [input.tenant_id, input.recovery_id])).rows[0] as TargetRow | undefined;
        if (target === undefined) return { ok: false as const, code: "not_found" as const };
        personId = target.person_id;
        kind = target.kind;
        // En forespørsel hvis levetid er passert kan ikke godkjennes (databasetriggeren nekter det også; som succession): `expired`, selv om sveipet ikke har merket den ennå (fiks-runde 2, B-L1).
        if (target.lapsed === true && (target.state === "awaiting_approval" || target.state === "approved")) return { ok: false as const, code: "expired" as const };
        const device = (await client.query(DEVICE_SQL, [input.tenant_id, approval.approving_device_id])).rows[0] as DeviceRow | undefined;
        const roles = (await client.query(ROLE_SQL, [input.tenant_id, approval.approver_person_id])).rows[0] as RoleFacts;
        let fingerprint: string | null = null;
        let signatureOk = false;
        if (device !== undefined && device.public_key_pem !== null) {
          try {
            const key = assertEd25519PublicKeyPem(device.public_key_pem);
            fingerprint = fingerprintPem(device.public_key_pem);
            signatureOk = cryptoVerify(null, recoveryApprovalSigningBytes(recoveryApprovalPayloadOf(approval)), key, Buffer.from(approval.signature, "base64"));
          } catch {
            signatureOk = false;
          }
        }
        const verdict = evaluateRecoveryApproval({
          approval,
          target: { tenant_id: target.tenant_id, recovery_id: target.recovery_id, subject_person_id: target.person_id, kind: target.kind, state: target.state },
          facts: {
            role: target.kind === "succession" ? (roles.is_custodian ? "custodian" : null) : roles.is_owner ? "org_owner" : null,
            device: device === undefined ? null : {
              tenant_id: device.tenant_id, person_id: device.person_id, device_id: device.device_id, device_kind: device.device_kind, revoked: device.revoked_at !== null, key_fingerprint: fingerprint,
              trust: { state: device.trust_state, device_kind_source: device.device_kind_source, evidence: device.evidence }, signature_ok: signatureOk
            }
          },
          now_ms: nowMs,
          trustPolicy: this.options.trustPolicy
        });
        if (!verdict.ok) return { ok: false as const, code: verdict.code };
        const insert = await client.query("SAVEPOINT jarvis_recovery_approval").then(async () => {
          try {
            await client.query(
              `INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, approving_device_id, decision, evidence_digest)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [input.tenant_id, input.recovery_id, `apr-${randomUUID()}`, verdict.approver_kind, `person:${approval.approver_person_id}`, fingerprint, approval.approving_device_id, approval.decision, sha256(recoveryApprovalSigningBytes(recoveryApprovalPayloadOf(approval)))]
            );
            await client.query("RELEASE SAVEPOINT jarvis_recovery_approval");
            return null;
          } catch (err) {
            await client.query("ROLLBACK TO SAVEPOINT jarvis_recovery_approval");
            await client.query("RELEASE SAVEPOINT jarvis_recovery_approval");
            return err as { code?: string };
          }
        });
        if (insert !== null) return { ok: false as const, code: insert.code === "23505" ? ("already_recorded" as const) : ("rejected_by_database" as const) };
        if (approval.decision === "deny") {
          await client.query("UPDATE recovery_requests SET state = 'denied', last_reason_code = 'denied_by_owner' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'awaiting_approval'", [input.tenant_id, input.recovery_id]);
          await writeAudit(client, { tenant_id: input.tenant_id, person_id: target.person_id }, { type: RECOVERY_AUDIT_TYPES.denied, decision: "DENY", reason: "denied_by_owner", payload: recoveryAuditPayload({ kind: target.kind, state: "denied", code: "denied_by_owner", recovery_id: target.recovery_id }) });
          return { ok: true as const, decision: "deny" as const, state: "denied" as RecoveryState, approvals: 0 };
        }
        const counts = (await client.query(COUNT_SQL, [input.tenant_id, input.recovery_id])).rows[0] as { approve: number; deny: number };
        const enough = counts.approve >= approvalsNeeded(target.kind) && counts.deny === 0;
        let state: RecoveryState = target.state;
        if (enough) {
          const steps: RecoveryVerificationStep[] = target.kind === "succession" ? ["approval_recorded", "custodian_quorum"] : ["approval_recorded"];
          await client.query(`UPDATE recovery_requests SET state = 'approved', verification_steps = ${STEPS_SQL}, last_reason_code = 'approved' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'awaiting_approval'`, [input.tenant_id, input.recovery_id, steps]);
          state = "approved";
        }
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: target.person_id }, {
          type: RECOVERY_AUDIT_TYPES.approved, decision: "ALLOW", reason: enough ? "approved" : "approval_recorded",
          payload: { ...recoveryAuditPayload({ kind: target.kind, state, code: enough ? "approved" : "approval_recorded", recovery_id: target.recovery_id }), approvals: counts.approve }
        });
        return { ok: true as const, decision: "approve" as const, state, approvals: counts.approve };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
    if (outcome.ok) {
      await this.emit("recovery_approval_recorded", input.tenant_id, outcome.decision === "deny" ? "denied_by_owner" : outcome.state === "approved" ? "approved" : "approval_recorded", { recovery_id: input.recovery_id, person_id: personId, count: outcome.approvals });
      if (outcome.state === "approved" || outcome.state === "denied") await this.options.runtime?.notifyEvent(input.tenant_id, input.recovery_id, personId, kind, outcome.state === "approved" ? "approved" : "cancelled");
    }
    return outcome;
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // operatør (plattformeierens NAS-CLI)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Plattformeierens egen beslutning (admin-pool, ops-CLI): `approve` registrerer en `operator`-godkjenning for en vanlig recovery som venter på godkjenning; den kan ALDRI godkjenne en succession (kun custodians; databasen avviser det). `deny` avslutter en åpen recovery. Begge krever at
   * recoveryen er i riktig tilstand (databasevakten).
   */
  async operatorDecision(input: { readonly tenant_id: string; readonly recovery_id: string; readonly decision: "approve" | "deny" }): Promise<OperatorOutcome> {
    if (!isValidTenantIdInput(input.tenant_id)) return { ok: false, code: "not_found" };
    let result: OperatorOutcome;
    let personId = "";
    let kind: RecoveryKind = "lost_device";
    try {
      result = await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
        const target = (await client.query(TARGET_SQL, [input.tenant_id, input.recovery_id])).rows[0] as TargetRow | undefined;
        if (target === undefined) return { ok: false as const, code: "not_found" as const };
        personId = target.person_id;
        kind = target.kind;
        if (!(["requested", "notifying", "cooling_off", "awaiting_approval", "approved"] as string[]).includes(target.state)) return { ok: false as const, code: "not_open" as const };
        if (input.decision === "deny") {
          await client.query(`UPDATE recovery_requests SET state = 'denied', last_reason_code = 'denied_by_owner' WHERE tenant_id = $1 AND recovery_id = $2 AND state IN ${OPEN_STATES}`, [input.tenant_id, input.recovery_id]);
          await writeAudit(client, { tenant_id: input.tenant_id, person_id: target.person_id }, { type: RECOVERY_AUDIT_TYPES.denied, decision: "DENY", reason: "denied_by_owner", payload: recoveryAuditPayload({ kind: target.kind, state: "denied", code: "denied_by_owner", recovery_id: target.recovery_id, via: "operator_cli" }) });
          return { ok: true as const, state: "denied" as RecoveryState };
        }
        if (target.kind === "succession") return { ok: false as const, code: "operator_not_allowed" as const };
        // En forespørsel hvis levetid er passert er ikke lenger åpen for godkjenning (fiks-runde 2, B-L1).
        if (target.state !== "awaiting_approval" || target.lapsed === true) return { ok: false as const, code: "not_open" as const };
        await client.query("SAVEPOINT jarvis_recovery_operator");
        try {
          await client.query(
            `INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, approving_device_id, decision, evidence_digest)
             VALUES ($1, $2, $3, 'operator', 'system:operator_cli', NULL, NULL, 'approve', NULL)`,
            [input.tenant_id, input.recovery_id, `apr-${randomUUID()}`]
          );
          await client.query("RELEASE SAVEPOINT jarvis_recovery_operator");
        } catch (err) {
          await client.query("ROLLBACK TO SAVEPOINT jarvis_recovery_operator");
          await client.query("RELEASE SAVEPOINT jarvis_recovery_operator");
          return { ok: false as const, code: (err as { code?: string }).code === "23505" ? ("already_recorded" as const) : ("rejected_by_database" as const) };
        }
        await client.query(`UPDATE recovery_requests SET state = 'approved', verification_steps = ${STEPS_SQL}, last_reason_code = 'approved' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'awaiting_approval'`, [input.tenant_id, input.recovery_id, ["approval_recorded"]]);
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: target.person_id }, { type: RECOVERY_AUDIT_TYPES.approved, decision: "ALLOW", reason: "approved", payload: recoveryAuditPayload({ kind: target.kind, state: "approved", code: "approved", recovery_id: target.recovery_id, via: "operator_cli" }) });
        return { ok: true as const, state: "approved" as RecoveryState };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
    if (result.ok) {
      await this.emit("recovery_approval_recorded", input.tenant_id, result.state === "denied" ? "denied_by_owner" : "approved", { recovery_id: input.recovery_id, person_id: personId });
      await this.options.runtime?.notifyEvent(input.tenant_id, input.recovery_id, personId, kind, result.state === "approved" ? "approved" : "cancelled");
    }
    return result;
  }

  /** Eier/operatør avbryter en åpen recovery (`cancelled_by_owner`). */
  async cancelByOwner(input: { readonly tenant_id: string; readonly recovery_id: string }): Promise<{ readonly ok: boolean }> {
    if (!isValidTenantIdInput(input.tenant_id)) return { ok: false };
    const row = await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
      const moved = await client.query(
        `UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'cancelled_by_owner' WHERE tenant_id = $1 AND recovery_id = $2 AND state IN ${OPEN_STATES} RETURNING person_id, kind`,
        [input.tenant_id, input.recovery_id]
      );
      const found = moved.rows[0] as { person_id: string; kind: RecoveryKind } | undefined;
      if (found === undefined) return null;
      await writeAudit(client, { tenant_id: input.tenant_id, person_id: found.person_id }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "ALLOW", reason: "cancelled_by_owner", payload: recoveryAuditPayload({ kind: found.kind, state: "cancelled", code: "cancelled_by_owner", recovery_id: input.recovery_id, via: "operator_cli" }) });
      return found;
    });
    if (row === null) return { ok: false };
    await this.emit("recovery_cancelled", input.tenant_id, "cancelled_by_owner", { recovery_id: input.recovery_id, person_id: row.person_id });
    await this.options.runtime?.notifyEvent(input.tenant_id, input.recovery_id, row.person_id, row.kind, "cancelled");
    return { ok: true };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // fullføring
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Fullfører en GODKJENT recovery, ALT i ÉN transaksjon med radlås (`FOR UPDATE`) fra første lesing til siste skriving (fiks-runde 1, A-M3/B-L2): to samtidige fullføringer serialiseres (den andre ser `completed` og får `not_approved`), og ingen billett kan utstedes uten at den
   * samme transaksjonen fullfører (en feil etter billetten ruller billetten tilbake). Rekkefølgen er fast: tilstand -> medlemskapet er fortsatt brukbart (ellers avbrytes recoveryen: `membership_changed`) -> godkjennerne REVURDERES NÅ (rolle, enhet, nøkkel, tilbakekalling, tillit; `recheckRecoveryApprover`;
   * ellers `approver_role_lost` | `approver_device_*` og recoveryen står `approved`) -> enhetstypen (kun ekte brukerenheter) -> IdP-porten (`new_passkey`, `account_recovery`; EXTERNAL) -> innrullingsbilletten via den EKSISTERENDE `createEnrollmentTicket` (`lost_device`, `account_recovery`) -> `completed`
   * (databasen krever en fullføringshandling og resultatet `ok`). Billettens hemmelighet er i svaret og ingen annen plass. En feil lar recoveryen stå `approved` (prøv igjen eller avbryt). `succession` fullføres av `SuccessionService`.
   */
  async complete(input: { readonly tenant_id: string; readonly recovery_id: string; readonly device_kind?: EnrollableDeviceKind | undefined; readonly ttl_minutes?: number | undefined; readonly device_id?: string | undefined }): Promise<CompleteOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string") return { ok: false, code: "not_found" };
    const nowMs = this.options.clock?.() ?? Date.now();
    const after: Array<() => Promise<void>> = [];
    let personId = "";
    let kind: RecoveryKind = "lost_device";
    let outcome: CompleteOutcome;
    try {
      outcome = await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client): Promise<CompleteOutcome> => {
        // En fullføring som sitter fast (IdP-porten) skal ikke holde en annen fullføring for evig: den andre gir `busy`.
        await client.query("SELECT set_config('lock_timeout', $1, true)", [`${Math.max(1, Math.floor(this.options.lockTimeoutMs ?? 10_000))}ms`]);
        const row = (await client.query(TARGET_SQL, [input.tenant_id, input.recovery_id])).rows[0] as TargetRow | undefined;
        if (row === undefined) return { ok: false, code: "not_found" };
        personId = row.person_id;
        kind = row.kind;
        if (row.state !== "approved") return { ok: false, code: "not_approved" };
        if (row.kind === "succession") return { ok: false, code: "wrong_kind" };
        // Levetiden er passert (databasens klokke): ingenting utstedes, som for succession; recoveryen kan kun utløpe (sveipet) eller avbrytes (fiks-runde 2, B-L1).
        if (row.lapsed === true) return { ok: false, code: "expired" };
        const member = (await client.query(MEMBER_SQL, [row.person_id, input.tenant_id])).rows[0] as { status: string; started: boolean; not_expired: boolean; lifecycle_state: string | null; has_profile: boolean } | undefined;
        const usable = member !== undefined && membershipUsabilityFromWindow(member.status, member.started === true, member.not_expired === true).usable && (member.has_profile !== true || orgLifecycleCapabilities(String(member.lifecycle_state)).sessions_allowed);
        if (!usable) {
          // Medlemskapet er endret siden godkjenningen: recoveryen avbrytes (aldri fullført mot et medlemskap som ikke lenger finnes).
          const moved = await client.query("UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'membership_changed' WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'approved'", [input.tenant_id, input.recovery_id]);
          if ((moved.rowCount ?? 0) === 1) await writeAudit(client, { tenant_id: input.tenant_id, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "DENY", reason: "membership_changed", payload: recoveryAuditPayload({ kind: row.kind, state: "cancelled", code: "membership_changed", recovery_id: row.recovery_id }) });
          after.push(() => this.emit("recovery_cancelled", input.tenant_id, "membership_changed", { recovery_id: row.recovery_id, person_id: row.person_id }));
          return { ok: false, code: "membership_changed" };
        }
        // Godkjenneren har mistet rollen, enheten er tilbakekalt/byttet/nedgradert etter godkjenningen: ingenting utstedes. Recoveryen står `approved` til den avbrytes, avslås eller utløper; en NY godkjenning kan ikke gis i denne tilstanden.
        const approvers = await this.recheckApprovers(client, row, nowMs);
        if (!approvers.ok) {
          await writeAudit(client, { tenant_id: input.tenant_id, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason: approvers.code, payload: recoveryAuditPayload({ kind: row.kind, state: "approved", code: approvers.code, recovery_id: row.recovery_id }) });
          after.push(() => this.emit("recovery_conflict", input.tenant_id, approvers.code, { recovery_id: row.recovery_id, person_id: row.person_id }));
          return { ok: false, code: approvers.code };
        }
        const needsTicket = row.kind === "lost_device" || row.kind === "account_recovery";
        const needsPasskey = row.kind === "new_passkey" || row.kind === "account_recovery";
        if (needsTicket && input.device_kind === undefined) return { ok: false, code: "device_kind_required" };
        // En tjeneste-, port- eller skriptklient kan aldri bli enheten en gjenopprettet person får tilbake (samme lukkede tabell som andre-enhet).
        if (needsTicket && !recoveryTicketDeviceKindAllowed(input.device_kind)) return { ok: false, code: "device_kind_not_allowed" };
        const action: RecoveryCompletionAction = row.kind === "lost_device" ? "issue_enrollment_ticket" : row.kind === "new_passkey" ? "reset_passkey" : "issue_ticket_and_reset_passkey";

        // IdP først (kan feile uten sideeffekt hos oss); billetten sist, i SAMME transaksjon som fullføringen (en billett uten fullføring er den mest verdifulle halvferdige tilstanden).
        // Porten har en FRIST (fiks-runde 2, B-L3): en port som henger gir `idp_unavailable` og slipper radlåsen og `FOR SHARE`-låsene (raden er uendret), i stedet for å holde dem for evig.
        if (needsPasskey) {
          const result = await this.resetPasskeyWithin(input.tenant_id, row);
          if (!result.ok) {
            const idpCode = result.code;
            after.push(() => this.emit("recovery_blocked_notification", input.tenant_id, idpCode, { recovery_id: row.recovery_id, person_id: row.person_id }));
            return { ok: false, code: idpCode };
          }
        }
        let ticket: { secret: string; expires_at: Date } | undefined;
        if (needsTicket) {
          try {
            const ttl = input.ttl_minutes === undefined ? 15 : Math.min(60, Math.max(1, Math.floor(input.ttl_minutes)));
            const created = await createEnrollmentTicket(client, {
              tenant_id: input.tenant_id, person_id: row.person_id, ttl_minutes: ttl, device_kind: input.device_kind as EnrollableDeviceKind,
              ...(input.device_id !== undefined && isStoredId(input.device_id) ? { device_id: input.device_id } : {})
            });
            ticket = { secret: created.ticket, expires_at: created.expires_at };
          } catch {
            // (en feilet INSERT avbryter transaksjonen: ingenting er skrevet)
            return { ok: false, code: "ticket_failed" };
          }
        }
        const moved = await client.query(
          `UPDATE recovery_requests SET state = 'completed', completion_action = $3, completion_result = 'ok', verification_steps = ARRAY(SELECT DISTINCT s FROM unnest(verification_steps || ARRAY['completion_executed']::text[]) AS s), last_reason_code = 'completed'
            WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'approved'`,
          [input.tenant_id, input.recovery_id, action]
        );
        if ((moved.rowCount ?? 0) !== 1) throw new Error("recovery_not_approved");
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.completed, decision: "ALLOW", reason: "completed", payload: { ...recoveryAuditPayload({ kind: row.kind, state: "completed", code: "completed", recovery_id: row.recovery_id }), action } });
        return { ok: true, action, ...(ticket !== undefined ? { ticket } : {}) };
      });
    } catch (err) {
      return { ok: false, code: (err as { code?: string }).code === "55P03" ? "busy" : "rejected_by_database" };
    }
    for (const effect of after) await effect();
    if (outcome.ok) {
      await this.emit("recovery_completed", input.tenant_id, "completed", { recovery_id: input.recovery_id, person_id: personId });
      await this.options.runtime?.notifyEvent(input.tenant_id, input.recovery_id, personId, kind, "completed");
    }
    return outcome;
  }

  /**
   * IdP-porten (passnøkkel-tilbakestilling) med frist: et unntak er `idp_failed`, ingen svar innen `idpTimeoutMs` er `idp_unavailable` (utfallet hos IdP er da UKJENT: operatøren prøver igjen, tilbakestillingen er idempotent hos leverandøren). Et sent svar etter fristen ignoreres. Fiks-runde 2, B-L3.
   */
  private async resetPasskeyWithin(tenantId: string, row: TargetRow): Promise<Awaited<ReturnType<IdentityRecoveryPort["resetPasskey"]>>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<{ readonly ok: false; readonly code: "idp_unavailable" }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, code: "idp_unavailable" }), Math.max(1, Math.floor(this.options.idpTimeoutMs ?? RECOVERY_IDP_TIMEOUT_MS)));
    });
    const call = (async () => {
      try {
        return await this.options.identity.resetPasskey({ tenant_id: tenantId, person_id: row.person_id, recovery_id: row.recovery_id });
      } catch {
        return { ok: false, code: "idp_failed" } as const;
      }
    })();
    try {
      return await Promise.race([call, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Revurderer godkjennerne PÅ FULLFØRINGSTIDSPUNKTET (innenfor fullføringens transaksjon; radene som avgjør rollen og enheten låses med `FOR SHARE`): minst `approvalsNeeded(kind)` godkjenninger må fortsatt telle. En operatørgodkjenning teller alltid; en org-eiers godkjenning
   * teller kun hvis personen FORTSATT er org-eier og enheten fortsatt finnes med samme nøkkel, ikke er tilbakekalt og fortsatt er tillitsfull (`recheckRecoveryApprover`). Første feilkode returneres når for få teller.
   */
  private async recheckApprovers(client: pg.PoolClient, row: TargetRow, nowMs: number): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: RecoveryApproverRecheckCode }> {
    const approvals = (await client.query(APPROVALS_SQL, [row.tenant_id, row.recovery_id])).rows as Array<{ approver_kind: string; approver_ref: string; approver_key_fingerprint: string | null; approving_device_id: string | null }>;
    let valid = 0;
    let failure: RecoveryApproverRecheckCode | null = null;
    for (const approval of approvals) {
      if (approval.approver_kind === "operator") {
        valid += 1;
        continue;
      }
      const verdict = await recheckStoredApproval(client, { tenant_id: row.tenant_id, kind: row.kind, approval, now_ms: nowMs, trustPolicy: this.options.trustPolicy });
      if (verdict.ok) valid += 1;
      else failure ??= verdict.code;
    }
    if (valid >= approvalsNeeded(row.kind)) return { ok: true };
    return { ok: false, code: failure ?? "approver_device_missing" };
  }
}
