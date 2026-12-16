import type pg from "pg";
import {
  RECOVERY_AUDIT_TYPES,
  SUCCESSION_AUDIT_TYPES,
  SUCCESSION_CAPABILITY_DEFAULT_DAYS,
  SUCCESSION_MIN_CUSTODIANS,
  evaluateSuccessionCapabilities,
  evaluateSuccessionStart,
  isStoredId,
  isSuccessionProofKind,
  isSuccessionProofRef,
  isSuccessionTrigger,
  isValidTenantIdInput,
  recoveryAuditPayload,
  secondDeviceKindAllowed,
  simulateSuccession,
  type DeviceTrustPolicy,
  type RecoveryState,
  type SuccessionCapability,
  type SuccessionCapabilityCode,
  type SuccessionCheckCode,
  type SuccessionSimulation,
  type SuccessionStartCode
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { fingerprintPem } from "./device-service.ts";
import { recheckStoredApproval } from "./recovery-approver-facts.ts";
import type { RecoveryRequestDenial, RecoveryService } from "./recovery-service.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, LG7, §4.2, K7): SUCCESSION (nødarv), ADMIN-banen (ops-CLI på NAS; aldri montert i api eller worker, ingen rute). Succession er SAMME tilstandsmaskin som en vanlig recovery (`kind = succession`; runtime-tjenesten oppretter og varsler), men:
 * krever `JARVIS_MC_RECOVERY=on` OG en eksplisitt aktivering per tenant (`succession_tenants`), en dokumentert trigger og et kort bevis fra LUKKEDE lister, at subjektet er en org-eier, minst to aktive custodians og at ALLE org-eiere kan varsles (de får koden for å avbryte); to godkjenninger fra
 * distinkte custodians (personer OG enhetsnøkler; databasen håndhever det, og `complete` sjekker det på nytt); og fullføringen gir en LUKKET mengde capabilities som ALLTID utløper (`capability_expires_at`, høyst 30 døgn) til custodianene som godkjente: aldri en varig owner-rolle.
 *
 * FAIL CLOSED: hver forutsetning feiler med en fast kode FØR noe opprettes; en fullføring er én transaksjon (capabilities og tilstand sammen, med radlås) og databasevaktene (`jarvis_succession_capabilities_guard`, `jarvis_recovery_requests_guard`) gjelder også her. `simulate` er en tørrkjøring: den leser og
 * beregner, men oppretter ingen recovery, sender ingenting og gir ingen capability (kun en revisjonsrad som bevis på at øvelsen ble kjørt).
 */

export type SuccessionAdminOutcome =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly code: "input_invalid" | "not_found" | "member_required" | "rejected_by_database" };

export type SuccessionStartOutcome =
  | { readonly ok: true; readonly recovery_id: string; readonly state: RecoveryState }
  | { readonly ok: false; readonly code: SuccessionStartCode | RecoveryRequestDenial };

export type SuccessionCompleteOutcome =
  | { readonly ok: true; readonly capabilities: readonly SuccessionCapability[]; readonly beneficiaries: number; readonly days: number }
  | { readonly ok: false; readonly code: "input_invalid" | "recovery_flag_off" | "not_found" | "wrong_kind" | "not_approved" | "expired" | "tenant_not_enabled" | "proof_invalid" | "quorum_lost" | SuccessionCapabilityCode | "rejected_by_database" };

export interface SuccessionFacts {
  readonly tenant_enabled: boolean;
  readonly subject_is_owner: boolean;
  readonly custodians_active: number;
  readonly custodian_keys_distinct: number;
  readonly owners_total: number;
  readonly owners_notifiable: number;
  readonly platform_channel_ready: boolean;
}

export interface SuccessionSimulationOutcome extends SuccessionSimulation {
  /** Tellerne simuleringen bygger på (aldri id-er, adresser eller nøkler). */
  readonly facts: SuccessionFacts;
}

export interface SuccessionServiceOptions {
  /** ADMIN-poolen (kun ops-CLI). */
  readonly adminPool: pg.Pool;
  /** Runtime-tjenesten oppretter og varsler recoveryen (`createRequest`, `advance`, `plan`, `notifyEvent`, `emit`). Aldri en egen tilstandsmaskin her. */
  readonly runtime: RecoveryService;
  /** `JARVIS_MC_RECOVERY === on` (komponert av kalleren fra `recoveryMode(env)`). Av: ingen start og ingen fullføring. */
  readonly recoveryEnabled: boolean;
  /** Millisekunder siden epoke (standard for `simulate`). Injiserbar for test og tørrkjøring. */
  readonly clock?: (() => number) | undefined;
  /** Tillitspolicyen for revurderingen av custodianenes enheter ved fullføring (standard: den innebygde, samme som godkjenningen). */
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
}

const OPEN_STATES = "('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')";
const RECOVERY_ID_RE = /^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Det samme mønsteret som `recovery_approvals_ref_ck` (`person:<id>`): en custodian med et id utenfor det kan aldri godkjenne og registreres derfor ikke. */
const CUSTODIAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ACTOR_RE = /^person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const OPERATOR_ACTOR = "system:operator_cli";

const FACTS_SQL = `SELECT
  EXISTS (SELECT 1 FROM succession_tenants s WHERE s.tenant_id = $1 AND s.enabled) AS tenant_enabled,
  (EXISTS (SELECT 1 FROM person_tenants pt WHERE pt.tenant_id = $1 AND pt.person_id = $2 AND pt.status = 'active' AND 'owner' = ANY(pt.org_roles))
   OR EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = $1 AND o.owner_person_id = $2)) AS subject_is_owner,
  (SELECT count(*)::int FROM succession_custodians c WHERE c.tenant_id = $1 AND c.status = 'active' AND c.person_id <> $2) AS custodians_active`;
const CUSTODIAN_DEVICES_SQL = `SELECT d.person_id, d.device_kind, d.public_key_pem
  FROM devices d JOIN succession_custodians c ON c.tenant_id = d.tenant_id AND c.person_id = d.person_id AND c.status = 'active'
  WHERE d.tenant_id = $1 AND c.person_id <> $2 AND d.revoked_at IS NULL AND d.trust_state = 'trusted' AND d.public_key_pem IS NOT NULL
  ORDER BY d.person_id, d.device_id LIMIT 500`;
const STEPS_SQL = "ARRAY(SELECT DISTINCT s FROM unnest(verification_steps || $3::text[]) AS s)";

export class SuccessionService {
  constructor(private readonly options: SuccessionServiceOptions) {}

  private nowMs(): number {
    return this.options.clock?.() ?? Date.now();
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // aktivering per tenant og custodians (eier-handlinger på admin-banen)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Aktiverer succession for en tenant (kreves i tillegg til flagget). Idempotent: `changed: false` når den allerede er aktiv. Revisjon: `succession.tenant_enabled`. */
  async enableTenant(input: { readonly tenant_id: string; readonly by?: string | undefined }): Promise<SuccessionAdminOutcome> {
    const by = actorOf(input.by);
    if (!isValidTenantIdInput(input.tenant_id) || by === null) return { ok: false, code: "input_invalid" };
    try {
      const changed = await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
        const result = await client.query(
          `INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, clock_timestamp(), $2)
           ON CONFLICT (tenant_id) DO UPDATE SET enabled = true, enabled_at = clock_timestamp(), enabled_by = EXCLUDED.enabled_by, updated_at = clock_timestamp() WHERE succession_tenants.enabled = false`,
          [input.tenant_id, by]
        );
        if ((result.rowCount ?? 0) !== 1) return false;
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, { type: SUCCESSION_AUDIT_TYPES.tenant_enabled, decision: "ALLOW", reason: "tenant_enabled", payload: { kind: "succession", by_kind: by === OPERATOR_ACTOR ? "operator" : "person" } });
        return true;
      });
      return { ok: true, changed };
    } catch (err) {
      return { ok: false, code: (err as { code?: string }).code === "23503" ? "not_found" : "rejected_by_database" };
    }
  }

  /**
   * Deaktiverer succession for en tenant: nødstopp. En ÅPEN succession for tenanten avbrytes i samme transaksjon (`cancelled_by_owner`; eierne varsles etterpå), og databasevakten nekter nye godkjenninger. Allerede gitte capabilities er uberørt (tilbakekall dem med `revokeCapabilities`).
   * Revisjon: `succession.tenant_disabled`.
   */
  async disableTenant(input: { readonly tenant_id: string }): Promise<SuccessionAdminOutcome> {
    if (!isValidTenantIdInput(input.tenant_id)) return { ok: false, code: "input_invalid" };
    let cancelled: Array<{ recovery_id: string; person_id: string }> = [];
    let changed = false;
    try {
      await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
        const result = await client.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL, updated_at = clock_timestamp() WHERE tenant_id = $1 AND enabled", [input.tenant_id]);
        changed = (result.rowCount ?? 0) === 1;
        if (!changed) return;
        const moved = await client.query(
          `UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'cancelled_by_owner' WHERE tenant_id = $1 AND kind = 'succession' AND state IN ${OPEN_STATES} RETURNING recovery_id, person_id`,
          [input.tenant_id]
        );
        cancelled = moved.rows as Array<{ recovery_id: string; person_id: string }>;
        for (const row of cancelled) {
          await writeAudit(client, { tenant_id: input.tenant_id, person_id: row.person_id }, { type: RECOVERY_AUDIT_TYPES.cancelled, decision: "ALLOW", reason: "cancelled_by_owner", payload: recoveryAuditPayload({ kind: "succession", state: "cancelled", code: "cancelled_by_owner", recovery_id: row.recovery_id, via: "operator_cli" }) });
        }
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, { type: SUCCESSION_AUDIT_TYPES.tenant_disabled, decision: "ALLOW", reason: "tenant_disabled", payload: { kind: "succession", cancelled: cancelled.length } });
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
    for (const row of cancelled) {
      await this.options.runtime.emit("recovery_cancelled", input.tenant_id, "cancelled_by_owner", { recovery_id: row.recovery_id, person_id: row.person_id });
      await this.options.runtime.notifyEvent(input.tenant_id, row.recovery_id, row.person_id, "succession", "cancelled");
    }
    return { ok: true, changed };
  }

  /** Legger til en custodian (må være et aktivt medlem av tenanten: godkjenningen signeres av en enhet registrert der). Idempotent; en fjernet custodian kan settes aktiv igjen. Revisjon: `succession.custodian_added`. */
  async addCustodian(input: { readonly tenant_id: string; readonly person_id: string; readonly by?: string | undefined }): Promise<SuccessionAdminOutcome> {
    const by = actorOf(input.by);
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.person_id !== "string" || !isStoredId(input.person_id) || !CUSTODIAN_ID_RE.test(input.person_id) || by === null) return { ok: false, code: "input_invalid" };
    try {
      return await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client): Promise<SuccessionAdminOutcome> => {
        const member = await client.query("SELECT 1 FROM person_tenants WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [input.tenant_id, input.person_id]);
        if ((member.rowCount ?? 0) !== 1) return { ok: false, code: "member_required" };
        const result = await client.query(
          `INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, $2, 'active', $3)
           ON CONFLICT (tenant_id, person_id) DO UPDATE SET status = 'active', removed_at = NULL, added_at = clock_timestamp(), added_by = EXCLUDED.added_by WHERE succession_custodians.status = 'removed'`,
          [input.tenant_id, input.person_id, by]
        );
        const changed = (result.rowCount ?? 0) === 1;
        if (changed) await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, { type: SUCCESSION_AUDIT_TYPES.custodian_added, decision: "ALLOW", reason: "custodian_added", payload: { kind: "succession", custodian: input.person_id } });
        return { ok: true, changed };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  /** Fjerner en custodian. En godkjenning den allerede har gitt står, men `complete` krever at godkjennerne fortsatt er aktive (kvorumet kan gå tapt: `quorum_lost`). Revisjon: `succession.custodian_removed`. */
  async removeCustodian(input: { readonly tenant_id: string; readonly person_id: string }): Promise<SuccessionAdminOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.person_id !== "string" || !isStoredId(input.person_id)) return { ok: false, code: "input_invalid" };
    try {
      return await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client): Promise<SuccessionAdminOutcome> => {
        const known = await client.query("SELECT status FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2 FOR UPDATE", [input.tenant_id, input.person_id]);
        if ((known.rowCount ?? 0) !== 1) return { ok: false, code: "not_found" };
        const result = await client.query("UPDATE succession_custodians SET status = 'removed', removed_at = clock_timestamp() WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [input.tenant_id, input.person_id]);
        const changed = (result.rowCount ?? 0) === 1;
        if (changed) await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, { type: SUCCESSION_AUDIT_TYPES.custodian_removed, decision: "ALLOW", reason: "custodian_removed", payload: { kind: "succession", custodian: input.person_id } });
        return { ok: true, changed };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // forutsetninger (delt av start og simulate)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Leser forutsetningene (kun lesing; ingen sending): aktivering, om subjektet er en eier, antall aktive custodians (ikke subjektet), hvor mange DISTINKTE godkjenninger som er mulig (custodians med en betrodd enhet av en tillatt type, og distinkte nøkkelavtrykk blant dem),
   * hvor mange org-eiere som har en brukbar kontakt, og om plattformkanalen er klar. Tilliten her er et ANSLAG (`trust_state = trusted`): den ekte godkjenningen verifiseres på nytt av `RecoveryAdminService.recordApproval`.
   */
  async facts(tenantId: string, subjectPersonId: string): Promise<SuccessionFacts> {
    const read = await withTenantTransaction(this.options.adminPool, tenantId, async (client) => {
      const base = (await client.query(FACTS_SQL, [tenantId, subjectPersonId])).rows[0] as { tenant_enabled: boolean; subject_is_owner: boolean; custodians_active: number };
      const devices = (await client.query(CUSTODIAN_DEVICES_SQL, [tenantId, subjectPersonId])).rows as Array<{ person_id: string; device_kind: unknown; public_key_pem: string }>;
      return { base, devices };
    });
    const keysByPerson = new Map<string, Set<string>>();
    const allKeys = new Set<string>();
    for (const device of read.devices) {
      if (!secondDeviceKindAllowed(device.device_kind)) continue;
      let fingerprint: string;
      try {
        fingerprint = fingerprintPem(device.public_key_pem);
      } catch {
        continue;
      }
      allKeys.add(fingerprint);
      const keys = keysByPerson.get(device.person_id) ?? new Set<string>();
      keys.add(fingerprint);
      keysByPerson.set(device.person_id, keys);
    }
    const plan = await this.options.runtime.plan(tenantId, subjectPersonId);
    const subjectIsOwner = read.base.subject_is_owner === true;
    return {
      tenant_enabled: read.base.tenant_enabled === true,
      subject_is_owner: subjectIsOwner,
      custodians_active: Number(read.base.custodians_active),
      // Det største antallet godkjenninger med distinkte personer OG distinkte nøkler som kan oppnås.
      custodian_keys_distinct: Math.min(keysByPerson.size, allKeys.size),
      owners_total: (subjectIsOwner ? 1 : 0) + plan.owners.length,
      owners_notifiable: (subjectIsOwner && plan.subject.status === "found" ? 1 : 0) + plan.owners.filter((owner) => owner.status === "found").length,
      platform_channel_ready: plan.platform.status === "found"
    };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // start
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Starter en succession for `subject_person_id` (en org-eier). ALLE forutsetninger kontrolleres FØR noe opprettes (`evaluateSuccessionStart`: flagg, aktivering, trigger, bevis, eier, custodians, varsling av alle eiere, nedkjøling); et avslag revideres (`recovery.blocked`). Så oppretter runtime-tjenesten recoveryen
   * (`recovery_started`-nedgradering av subjektets enheter først; én åpen per person) og varsler plattformen, ALLE org-eiere og subjektet (som får koden for å avbryte). Nedkjølingen er standard 72 t (`cooling_off_s`: null; gulv 24 t). Revisjon: `succession.started` (i tillegg til `recovery.requested`).
   */
  async start(input: {
    readonly tenant_id: string;
    readonly subject_person_id: string;
    readonly trigger: unknown;
    readonly proof_kind: unknown;
    readonly proof_ref: unknown;
    readonly cooling_off_s?: number | null | undefined;
  }): Promise<SuccessionStartOutcome> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.subject_person_id !== "string" || !isStoredId(input.subject_person_id)) return { ok: false, code: "input_invalid" };
    const tenantId = input.tenant_id;
    const subject = input.subject_person_id;
    const facts = await this.facts(tenantId, subject);
    const verdict = evaluateSuccessionStart({
      recovery_enabled: this.options.recoveryEnabled, tenant_enabled: facts.tenant_enabled, trigger: input.trigger, proof_kind: input.proof_kind, proof_ref: input.proof_ref,
      subject_is_owner: facts.subject_is_owner, custodians_active: facts.custodians_active, owners_total: facts.owners_total, owners_notifiable: facts.owners_notifiable, cooling_off_s: input.cooling_off_s ?? null
    });
    if (!verdict.ok) {
      await withTenantTransaction(this.options.adminPool, tenantId, (client) =>
        writeAudit(client, { tenant_id: tenantId, person_id: subject }, { type: RECOVERY_AUDIT_TYPES.blocked, decision: "DENY", reason: verdict.code, payload: recoveryAuditPayload({ kind: "succession", state: "none", via: "operator_cli", code: verdict.code }) })
      ).catch(() => undefined);
      return { ok: false, code: verdict.code };
    }
    // `evaluateSuccessionStart` har godkjent verdiene: nå er de typet.
    const trigger = input.trigger as string;
    const proofKind = input.proof_kind as string;
    const proofRef = input.proof_ref as string;
    const created = await this.options.runtime.createRequest({ tenant_id: tenantId, person_id: subject, kind: "succession", via: "operator_cli" }, "succession", { succession: { trigger, proof_kind: proofKind, proof_ref: proofRef }, cooling_off_s: verdict.cooling_off_s });
    if (!created.ok) return { ok: false, code: created.code };
    await withTenantTransaction(this.options.adminPool, tenantId, (client) =>
      writeAudit(client, { tenant_id: tenantId, person_id: subject }, { type: SUCCESSION_AUDIT_TYPES.started, decision: "ALLOW", reason: "started", payload: { ...recoveryAuditPayload({ kind: "succession", state: "requested", via: "operator_cli", recovery_id: created.recovery_id }), trigger, proof_kind: proofKind, cooling_off_s: verdict.cooling_off_s } })
    );
    const advanced = await this.options.runtime.advance(tenantId, created.recovery_id);
    return { ok: true, recovery_id: created.recovery_id, state: advanced.ok ? advanced.state : created.state };
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // fullføring
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Fullfører en GODKJENT succession: gir en LUKKET mengde capabilities (`evaluateSuccessionCapabilities`: ingen ukjente, ingen duplikater, 1 til 30 døgn; standard 14) til custodianene som godkjente og FORTSATT er aktive, og flytter recoveryen til `completed` (handling `grant_succession_capabilities`).
   * Alt er én transaksjon med radlås. Kvorumet kontrolleres på nytt (minst to distinkte personer OG nøkler, alle aktive); et tapt kvorum etterlater recoveryen `approved` (den kan avbrytes og en ny succession startes). Capabilities utløper alltid (`capability_expires_at`).
   * Revisjon: `recovery.completed` og `succession.completed`.
   */
  async complete(input: { readonly tenant_id: string; readonly recovery_id: string; readonly capabilities: unknown; readonly days?: unknown }): Promise<SuccessionCompleteOutcome> {
    if (!this.options.recoveryEnabled) return { ok: false, code: "recovery_flag_off" };
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string" || !RECOVERY_ID_RE.test(input.recovery_id)) return { ok: false, code: "input_invalid" };
    const grant = evaluateSuccessionCapabilities(input.capabilities, input.days === undefined ? SUCCESSION_CAPABILITY_DEFAULT_DAYS : input.days);
    if (!grant.ok) return { ok: false, code: grant.code };
    const tenantId = input.tenant_id;
    const recoveryId = input.recovery_id;
    let subject = "";
    let outcome: SuccessionCompleteOutcome;
    try {
      outcome = await withTenantTransaction(this.options.adminPool, tenantId, async (client): Promise<SuccessionCompleteOutcome> => {
        const row = (await client.query(
          "SELECT person_id, kind, state, succession_trigger, proof_kind, proof_ref, (expires_at <= clock_timestamp()) AS lapsed FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 FOR UPDATE",
          [tenantId, recoveryId]
        )).rows[0] as { person_id: string; kind: string; state: string; succession_trigger: unknown; proof_kind: unknown; proof_ref: unknown; lapsed: boolean } | undefined;
        if (row === undefined) return { ok: false, code: "not_found" };
        subject = row.person_id;
        if (row.kind !== "succession") return { ok: false, code: "wrong_kind" };
        if (row.state !== "approved") return { ok: false, code: "not_approved" };
        if (row.lapsed === true) return { ok: false, code: "expired" };
        if (!isSuccessionTrigger(row.succession_trigger) || !isSuccessionProofKind(row.proof_kind) || !isSuccessionProofRef(row.proof_ref)) return { ok: false, code: "proof_invalid" };
        const enabled = await client.query("SELECT 1 FROM succession_tenants WHERE tenant_id = $1 AND enabled", [tenantId]);
        if ((enabled.rowCount ?? 0) !== 1) return { ok: false, code: "tenant_not_enabled" };
        // Kvorumet på nytt (fiks-runde 1, A-M3): godkjennerne REVURDERES NÅ (`recheckRecoveryApprover` via `recheckStoredApproval`; radene låses med `FOR SHARE`, så en samtidig fjerning eller nedgradering venter): personen er FORTSATT en aktiv custodian (og succession er aktivert),
        // enheten finnes med samme nøkkel, er ikke tilbakekalt og er fortsatt tillitsfull, og typen er en ekte brukerenhet. Så må de være distinkte personer med distinkte nøkler (unike indekser i databasen; her et eksplisitt andre lås).
        const approvals = (await client.query(
          "SELECT approver_ref, approver_key_fingerprint, approving_device_id FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2 AND decision = 'approve' AND approver_kind = 'custodian' ORDER BY approver_ref",
          [tenantId, recoveryId]
        )).rows as Array<{ approver_ref: string; approver_key_fingerprint: string | null; approving_device_id: string | null }>;
        const approvers: Array<{ person_id: string; fingerprint: string | null }> = [];
        const nowMs = this.nowMs();
        for (const approval of approvals) {
          const verdict = await recheckStoredApproval(client, { tenant_id: tenantId, kind: "succession", approval, now_ms: nowMs, trustPolicy: this.options.trustPolicy });
          if (verdict.ok) approvers.push({ person_id: approval.approver_ref.slice("person:".length), fingerprint: approval.approver_key_fingerprint });
        }
        const persons = [...new Set(approvers.map((a) => a.person_id))];
        const keys = new Set(approvers.map((a) => a.fingerprint).filter((fp): fp is string => fp !== null));
        if (persons.length < SUCCESSION_MIN_CUSTODIANS || keys.size < SUCCESSION_MIN_CUSTODIANS) return { ok: false, code: "quorum_lost" };
        for (const person of persons) {
          for (const capability of grant.capabilities) {
            await client.query(
              "INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(days => $5::int))",
              [tenantId, recoveryId, person, capability, grant.days]
            );
          }
        }
        const moved = await client.query(
          `UPDATE recovery_requests SET state = 'completed', completion_action = 'grant_succession_capabilities', completion_result = 'ok', verification_steps = ${STEPS_SQL}, last_reason_code = 'completed'
            WHERE tenant_id = $1 AND recovery_id = $2 AND state = 'approved'`,
          [tenantId, recoveryId, ["identity_proof_recorded", "completion_executed"]]
        );
        if ((moved.rowCount ?? 0) !== 1) throw new Error("recovery_not_approved");
        await writeAudit(client, { tenant_id: tenantId, person_id: subject }, { type: RECOVERY_AUDIT_TYPES.completed, decision: "ALLOW", reason: "completed", payload: { ...recoveryAuditPayload({ kind: "succession", state: "completed", code: "completed", recovery_id: recoveryId }), action: "grant_succession_capabilities" } });
        await writeAudit(client, { tenant_id: tenantId, person_id: subject }, {
          type: SUCCESSION_AUDIT_TYPES.completed, decision: "ALLOW", reason: "completed",
          payload: { ...recoveryAuditPayload({ kind: "succession", state: "completed", code: "completed", recovery_id: recoveryId }), capabilities: grant.capabilities, days: grant.days, beneficiaries: persons.length }
        });
        return { ok: true, capabilities: grant.capabilities, beneficiaries: persons.length, days: grant.days };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
    if (outcome.ok) {
      await this.options.runtime.emit("succession_completed", tenantId, "completed", { recovery_id: recoveryId, person_id: subject, count: outcome.beneficiaries });
      await this.options.runtime.notifyEvent(tenantId, recoveryId, subject, "succession", "completed");
    }
    return outcome;
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // capabilities (tilbakekall og lesing)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Tilbakekaller aktive capabilities fra en succession (alle, eller kun for én person). En utløpt tildeling røres ikke. Revisjon: `succession.capabilities_revoked` (antall). */
  async revokeCapabilities(input: { readonly tenant_id: string; readonly recovery_id: string; readonly person_id?: string | undefined }): Promise<{ readonly ok: true; readonly revoked: number } | { readonly ok: false; readonly code: "input_invalid" | "not_found" | "rejected_by_database" }> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.recovery_id !== "string" || !RECOVERY_ID_RE.test(input.recovery_id) || (input.person_id !== undefined && (typeof input.person_id !== "string" || !isStoredId(input.person_id)))) return { ok: false, code: "input_invalid" };
    try {
      return await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client) => {
        const known = await client.query("SELECT person_id FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 AND kind = 'succession'", [input.tenant_id, input.recovery_id]);
        const owner = known.rows[0] as { person_id: string } | undefined;
        if (owner === undefined) return { ok: false as const, code: "not_found" as const };
        const result = await client.query(
          "UPDATE succession_capabilities SET revoked_at = clock_timestamp() WHERE tenant_id = $1 AND recovery_id = $2 AND ($3::text IS NULL OR person_id = $3) AND revoked_at IS NULL AND capability_expires_at > clock_timestamp()",
          [input.tenant_id, input.recovery_id, input.person_id ?? null]
        );
        const revoked = result.rowCount ?? 0;
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: owner.person_id }, { type: SUCCESSION_AUDIT_TYPES.capabilities_revoked, decision: "ALLOW", reason: "capabilities_revoked", payload: { kind: "succession", recovery_id: input.recovery_id, revoked } });
        return { ok: true as const, revoked };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  /**
   * Capabilities en person har NÅ (ikke tilbakekalt og ikke utløpt; utløpet er ekskluderende, avgjort på databasens klokke eller den injiserte `asOfMs`). Dette er leseporten ops-CLI viser; en senere håndhever (MC-9) bruker samme vilkår med runtime-rollen (SELECT er gitt). Her gjøres ingen håndhevelse.
   */
  async activeCapabilities(tenantId: string, personId: string, asOfMs?: number): Promise<ReadonlyArray<{ readonly capability: SuccessionCapability; readonly expires_at_ms: number }>> {
    if (!isValidTenantIdInput(tenantId) || !isStoredId(personId)) return [];
    const rows = await withTenantTransaction(this.options.adminPool, tenantId, async (client) =>
      (await client.query(
        `SELECT capability, (EXTRACT(EPOCH FROM capability_expires_at) * 1000)::float8 AS expires_at_ms FROM succession_capabilities
          WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL AND capability_expires_at > COALESCE(to_timestamp($3::double precision / 1000.0), clock_timestamp()) ORDER BY capability`,
        [tenantId, personId, asOfMs === undefined || !Number.isFinite(asOfMs) ? null : asOfMs]
      )).rows as Array<{ capability: SuccessionCapability; expires_at_ms: number }>
    );
    return rows.map((row) => ({ capability: row.capability, expires_at_ms: Number(row.expires_at_ms) }));
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // simulate
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Tørrkjøring (den årlige øvelsen): leser forutsetningene og beregner `simulateSuccession` med den injiserte klokken. Oppretter ingen recovery, sender ingenting og gir ingen capability. En revisjonsrad (`succession.simulated`: kun resultat og kodene som sviktet) og signalet `succession_simulated`
   * er beviset på at øvelsen ble kjørt. Standardverdier for en øvelse: trigger `continuity_drill`, bevis `custodian_attestation` med en datert referanse.
   */
  async simulate(input: {
    readonly tenant_id: string;
    readonly subject_person_id: string;
    readonly trigger?: unknown;
    readonly proof_kind?: unknown;
    readonly proof_ref?: unknown;
    readonly capabilities?: readonly unknown[] | undefined;
    readonly capability_days?: number | undefined;
    readonly cooling_off_s?: number | null | undefined;
    readonly approvals_after_cooling_s?: number | undefined;
    readonly now_ms?: number | undefined;
  }): Promise<{ readonly ok: true; readonly simulation: SuccessionSimulationOutcome } | { readonly ok: false; readonly code: "input_invalid" }> {
    if (!isValidTenantIdInput(input.tenant_id) || typeof input.subject_person_id !== "string" || !isStoredId(input.subject_person_id)) return { ok: false, code: "input_invalid" };
    const tenantId = input.tenant_id;
    const subject = input.subject_person_id;
    const nowMs = input.now_ms ?? this.nowMs();
    const facts = await this.facts(tenantId, subject);
    const simulated = simulateSuccession({
      now_ms: nowMs, recovery_enabled: this.options.recoveryEnabled, tenant_enabled: facts.tenant_enabled,
      trigger: input.trigger === undefined ? "continuity_drill" : input.trigger, proof_kind: input.proof_kind === undefined ? "custodian_attestation" : input.proof_kind,
      proof_ref: input.proof_ref === undefined ? `drill-${Number.isFinite(nowMs) ? new Date(nowMs).toISOString().slice(0, 10) : "invalid"}` : input.proof_ref,
      subject_is_owner: facts.subject_is_owner, custodians_active: facts.custodians_active, custodian_keys_distinct: facts.custodian_keys_distinct, owners_total: facts.owners_total, owners_notifiable: facts.owners_notifiable,
      platform_channel_ready: facts.platform_channel_ready, cooling_off_s: input.cooling_off_s ?? null,
      ...(input.approvals_after_cooling_s !== undefined ? { approvals_after_cooling_s: input.approvals_after_cooling_s } : {}),
      ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}), ...(input.capability_days !== undefined ? { capability_days: input.capability_days } : {})
    });
    const failed: SuccessionCheckCode[] = simulated.checks.filter((check) => !check.ok).map((check) => check.code);
    await withTenantTransaction(this.options.adminPool, tenantId, (client) =>
      writeAudit(client, { tenant_id: tenantId, person_id: "system" }, { type: SUCCESSION_AUDIT_TYPES.simulated, decision: simulated.ready ? "ALLOW" : "DENY", reason: simulated.ready ? "ready" : "not_ready", payload: { kind: "succession", ready: simulated.ready, failed } })
    );
    await this.options.runtime.emit("succession_simulated", tenantId, simulated.ready ? "ready" : "not_ready", { count: failed.length });
    return { ok: true, simulation: { ...simulated, facts } };
  }
}

/** `person:<id>` eller operatøren (`system:operator_cli`); alt annet er ugyldig (positivt mønster; samme som CHECK i databasen). */
function actorOf(by: string | undefined): string | null {
  if (by === undefined) return OPERATOR_ACTOR;
  return ACTOR_RE.test(by) ? by : null;
}
