import type pg from "pg";
import { recheckRecoveryApprover, type DeviceTrustPolicy, type RecoveryApproverRecheckVerdict, type RecoveryKind } from "@jarvis/contracts";
import { fingerprintPem } from "./device-service.ts";
import { postureEvidenceAggSql } from "./device-trust-gate.ts";

/**
 * WP-MC4b (fiks-runde 1, A-M3/B-L2): hva databasen SIER NÅ om en godkjenner, delt av `RecoveryAdminService.complete` og `SuccessionService.complete` (INTERN modul: ikke eksportert fra pakkeindeksen). Rollen og enheten leses i kallerens transaksjon, og radene som avgjør dem låses med `FOR SHARE`,
 * så en samtidig nedgradering (rolle fjernet, enhet tilbakekalt eller nedgradert) venter til fullføringen er ferdig: da skjedde den ETTER fullføringen. Selve vurderingen er den rene `recheckRecoveryApprover` (tabelltestet i kontraktene).
 */

/**
 * Medlemskapsraden (alias `pt`) er BRUKBAR nå: aktiv, startet og ikke utløpt. Samme krav som plattformens brukbar-eier (`USABLE_OWNER_SQL` i medlemskapstjenesten), men på `clock_timestamp()`: transaksjonen kan ha ventet på en radlås. Fiks-runde 2, B-M2: en godkjenner som er suspendert, ikke startet
 * eller utløpt har ingen rolle her, uansett hva `org_roles`, eierpekeren eller custodian-raden sier (den vanligste måten å fjerne en eier på er å suspendere medlemskapet; en gjenværende eierpeker skal ikke la nøkkelen godkjenne en recovery).
 */
export const USABLE_MEMBER_PT_SQL = "pt.status = 'active' AND (pt.valid_from IS NULL OR pt.valid_from <= clock_timestamp()) AND (pt.valid_to IS NULL OR pt.valid_to > clock_timestamp())";

/**
 * Er personen NÅ org-eier (rollen i `org_roles`, eller organisasjonens eierpeker) og/eller en aktiv custodian i en tenant der succession er aktivert? BEGGE rollekildene krever en brukbar medlemsrad (`USABLE_MEMBER_PT_SQL`): eierpekeren joines mot den raden, og en custodian må fortsatt være et brukbart medlem.
 */
export const ROLE_SQL = `SELECT
  EXISTS (SELECT 1 FROM person_tenants pt WHERE pt.tenant_id = $1 AND pt.person_id = $2 AND ${USABLE_MEMBER_PT_SQL}
            AND ('owner' = ANY(pt.org_roles) OR EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = pt.tenant_id AND o.owner_person_id = pt.person_id))) AS is_owner,
  EXISTS (SELECT 1 FROM person_tenants pt WHERE pt.tenant_id = $1 AND pt.person_id = $2 AND ${USABLE_MEMBER_PT_SQL}
            AND EXISTS (SELECT 1 FROM succession_custodians c WHERE c.tenant_id = pt.tenant_id AND c.person_id = pt.person_id AND c.status = 'active')
            AND EXISTS (SELECT 1 FROM succession_tenants s WHERE s.tenant_id = pt.tenant_id AND s.enabled)) AS is_custodian`;

/** Enheten med tillitsbevisene; `FOR SHARE`: en samtidig tilbakekalling/nedgradering venter. */
export const DEVICE_SQL = `SELECT d.device_id, d.tenant_id, d.person_id, d.device_kind, d.revoked_at, d.public_key_pem, d.trust_state, d.device_kind_source, ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS evidence
  FROM devices d WHERE d.tenant_id = $1 AND d.device_id = $2 FOR SHARE`;

export interface RoleFacts {
  is_owner: boolean;
  is_custodian: boolean;
}

export interface DeviceRow {
  device_id: string;
  tenant_id: string;
  person_id: string;
  device_kind: unknown;
  revoked_at: Date | null;
  public_key_pem: string | null;
  trust_state: unknown;
  device_kind_source: unknown;
  evidence: unknown;
}

/** En lagret godkjenning slik `recovery_approvals` har den (godkjennerens person er `approver_ref` uten prefikset `person:`). */
export interface StoredApproval {
  readonly approver_ref: string;
  readonly approver_key_fingerprint: string | null;
  readonly approving_device_id: string | null;
}

/**
 * Revurderer EN lagret godkjenning (org-eier eller custodian) NÅ: låser rollerader og enhetsrad (`FOR SHARE`), leser rolle og enhet og kaller `recheckRecoveryApprover`. En godkjenning uten gyldig person eller enhet er `approver_device_missing` (kan ikke telle).
 * Operatørens godkjenning har ingen rolle eller enhet og revurderes aldri her (kalleren teller den alltid).
 */
export async function recheckStoredApproval(client: pg.PoolClient, args: { readonly tenant_id: string; readonly kind: RecoveryKind; readonly approval: StoredApproval; readonly now_ms: number; readonly trustPolicy?: DeviceTrustPolicy | undefined }): Promise<RecoveryApproverRecheckVerdict> {
  const { approval, tenant_id: tenantId } = args;
  const person = approval.approver_ref.startsWith("person:") ? approval.approver_ref.slice("person:".length) : "";
  if (person === "" || approval.approving_device_id === null) return { ok: false, code: "approver_device_missing" };
  await client.query("SELECT 1 FROM person_tenants WHERE tenant_id = $1 AND person_id = $2 FOR SHARE", [tenantId, person]);
  await client.query("SELECT 1 FROM organizations WHERE tenant_id = $1 FOR SHARE", [tenantId]);
  await client.query("SELECT 1 FROM succession_custodians WHERE tenant_id = $1 AND person_id = $2 FOR SHARE", [tenantId, person]);
  const roles = (await client.query(ROLE_SQL, [tenantId, person])).rows[0] as RoleFacts;
  const device = (await client.query(DEVICE_SQL, [tenantId, approval.approving_device_id])).rows[0] as DeviceRow | undefined;
  let fingerprint: string | null = null;
  if (device !== undefined && device.public_key_pem !== null) {
    try {
      fingerprint = fingerprintPem(device.public_key_pem);
    } catch {
      fingerprint = null;
    }
  }
  return recheckRecoveryApprover({
    kind: args.kind, approver_person_id: person, approving_device_id: approval.approving_device_id, approver_key_fingerprint: approval.approver_key_fingerprint,
    facts: {
      role: args.kind === "succession" ? (roles.is_custodian ? "custodian" : null) : roles.is_owner ? "org_owner" : null,
      device: device === undefined ? null : {
        tenant_id: device.tenant_id, person_id: device.person_id, device_id: device.device_id, device_kind: device.device_kind, revoked: device.revoked_at !== null, key_fingerprint: fingerprint,
        trust: { state: device.trust_state, device_kind_source: device.device_kind_source, evidence: device.evidence }, signature_ok: true
      }
    },
    now_ms: args.now_ms,
    trustPolicy: args.trustPolicy
  });
}
