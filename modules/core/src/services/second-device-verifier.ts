import { verify as cryptoVerify, type KeyObject } from "node:crypto";
import type pg from "pg";
import {
  AUTHORITY_AUDIT_TYPES,
  approvalV2StoredReason,
  authorityAuditPayload,
  evaluateSecondDeviceEvidence,
  parseSecondDeviceSigningBytes,
  type ApprovalV2DenialCode,
  type AuthoritySignal,
  type DeviceTrustPolicy,
  type IdentityContext,
  type SecondDeviceDenialCode,
  type SecondDeviceVerdictInternal,
  type ToolCall
} from "@jarvis/contracts";
import { AuthorityV2Gate, type ApprovalV2Check, type ApprovalV2Context, type AuthorityAuditEntry, type AuthorityV2GateOptions, type AuthorizationRequest, type SecondDeviceEvidenceVerifier } from "@jarvis/policy";
import { withTenantTransaction } from "../db/pool.ts";
import { assertEd25519PublicKeyPem, fingerprintPem } from "./device-service.ts";
import { postureEvidenceAggSql } from "./device-trust-gate.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV2, D-MC-29, K2): KILDEN til en andre signerende enhet. Implementerer MC-7-porten `SecondDeviceEvidenceVerifier` (uendret) med en Postgres-lesing, og leverer det servereide «initierende enhet er ikke den andre enheten»-kravet
 * som en subklasse av MC-7-gaten (ingen endring i MC-7-filene). Alt er DORMANT: kilden kobles kun med `JARVIS_MC_COMPANY_LOCK=enforce` (og authority v2 på); uten den gir en policy som krever en andre enhet fortsatt `second_device_unavailable` (DENY).
 *
 * `PgSecondDeviceEvidenceVerifier`: ALLE faktaene leses i ÉN setning (ett øyeblikksbilde: den andre enheten, hovedenheten, tilbakekalling, tillit og posture), så en tilbakekalling kan ikke smette mellom to lesinger. Selve avgjørelsen er den rene
 * `evaluateSecondDeviceEvidence` (contracts; hver betingelse a-g har sin egen interne kode). Porten svarer utad kun `second_device_invalid`; en feil (database, nøkkel, parsing) er `second_device_invalid` (fail closed).
 * Ingen hemmeligheter i logg: `onDenied` får kun en lukket kode og tenanten.
 */

const SQL = `SELECT s.device_id AS s_device_id, s.tenant_id AS s_tenant_id, s.person_id AS s_person_id, s.device_kind AS s_device_kind, s.public_key_pem AS s_key, s.revoked_at AS s_revoked_at,
       s.trust_state AS s_trust_state, s.device_kind_source AS s_kind_source, ${postureEvidenceAggSql("s.tenant_id", "s.device_id")} AS s_evidence,
       p.device_id AS p_device_id, p.public_key_pem AS p_key
  FROM (SELECT 1) AS one
  LEFT JOIN devices s ON s.tenant_id = $1 AND s.device_id = $2
  LEFT JOIN devices p ON p.tenant_id = $1 AND p.device_id = $3`;

interface Row {
  s_device_id: string | null;
  s_tenant_id: string | null;
  s_person_id: string | null;
  s_device_kind: unknown;
  s_key: string | null;
  s_revoked_at: Date | null;
  s_trust_state: unknown;
  s_kind_source: unknown;
  s_evidence: unknown;
  p_device_id: string | null;
  p_key: string | null;
}

/** En Ed25519-nøkkel og avtrykket av den, eller `null` når raden ikke har en gyldig nøkkel (fail closed). */
function keyOf(pem: string | null): { readonly key: KeyObject; readonly fingerprint: string } | null {
  if (pem === null) return null;
  try {
    return { key: assertEd25519PublicKeyPem(pem), fingerprint: fingerprintPem(pem) };
  } catch {
    return null;
  }
}

export interface PgSecondDeviceEvidenceVerifierOptions {
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
  /** Millisekunder siden epoke; standard `Date.now` (samme klokke som MC-7-gaten bruker). Injiserbar for test. */
  readonly clock?: (() => number) | undefined;
  /** Mottar den INTERNE avslagskoden (kun kode og tenant; aldri bevis, nøkler eller signaturer). Kaster aldri ut av verifikatoren. */
  readonly onDenied?: ((event: { readonly code: SecondDeviceDenialCode; readonly tenant_id: string }) => void) | undefined;
}

export class PgSecondDeviceEvidenceVerifier implements SecondDeviceEvidenceVerifier {
  private readonly clock: () => number;

  constructor(private readonly pool: pg.Pool, private readonly options: PgSecondDeviceEvidenceVerifierOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
  }

  async verify(input: Parameters<SecondDeviceEvidenceVerifier["verify"]>[0]): Promise<Awaited<ReturnType<SecondDeviceEvidenceVerifier["verify"]>>> {
    const verdict = await this.evaluate(input);
    if (verdict.ok) return { ok: true };
    try {
      this.options.onDenied?.({ code: verdict.code, tenant_id: input.tenant_id });
    } catch {
      // en logger kan aldri endre avgjørelsen
    }
    return { ok: false, code: "second_device_invalid" };
  }

  /** Den interne avgjørelsen (med den spesifikke koden); porten over reduserer den til `second_device_invalid`. Kaster aldri. */
  async evaluate(input: Parameters<SecondDeviceEvidenceVerifier["verify"]>[0]): Promise<SecondDeviceVerdictInternal> {
    try {
      const now = this.clock();
      const result = await withTenantTransaction(this.pool, input.tenant_id, (client) => client.query(SQL, [input.tenant_id, input.evidence.device_id, input.primary_device_id]));
      const row = result.rows[0] as Row | undefined;
      if (row === undefined) return { ok: false, code: "lookup_failed" };
      const second = row.s_device_id === null ? null : keyOf(row.s_key);
      let signatureOk = false;
      if (second !== null) {
        try {
          signatureOk = cryptoVerify(null, input.signing_bytes, second.key, Buffer.from(input.evidence.signature, "base64"));
        } catch {
          signatureOk = false;
        }
      }
      const primary = row.p_device_id === null ? null : { device_id: row.p_device_id, key_fingerprint: keyOf(row.p_key)?.fingerprint ?? null };
      return evaluateSecondDeviceEvidence({
        request: { tenant_id: input.tenant_id, primary_device_id: input.primary_device_id, approver_person_id: input.approver_person_id, evidence: input.evidence },
        binding: parseSecondDeviceSigningBytes(input.signing_bytes),
        candidate: row.s_device_id === null || row.s_tenant_id === null || row.s_person_id === null
          ? null
          : {
              tenant_id: row.s_tenant_id, person_id: row.s_person_id, device_id: row.s_device_id, device_kind: row.s_device_kind, revoked: row.s_revoked_at !== null,
              key_fingerprint: second?.fingerprint ?? null,
              trust: { state: row.s_trust_state, device_kind_source: row.s_kind_source, evidence: row.s_evidence },
              signature_ok: signatureOk
            },
        primary,
        now_ms: now,
        trustPolicy: this.options.trustPolicy
      });
    } catch {
      return { ok: false, code: "lookup_failed" };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Initierende enhet er ikke den andre enheten (HF3 §3.3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Er den INITIERENDE enheten (grantets enhet, `identity.device_id`: servereid, aldri klientens påstand) en ANNEN enhet enn den andre signerende enheten, på nøkkelnivå? Kaster ved en databasefeil (kalleren feiler lukket). */
export interface InitiatorDeviceCheck {
  distinct(tenantId: string, initiatingDeviceId: string, secondDeviceId: string): Promise<boolean>;
}

const INITIATOR_SQL = `SELECT i.device_id AS i_device_id, i.public_key_pem AS i_key, s.device_id AS s_device_id, s.public_key_pem AS s_key
  FROM (SELECT 1) AS one
  LEFT JOIN devices i ON i.tenant_id = $1 AND i.device_id = $2
  LEFT JOIN devices s ON s.tenant_id = $1 AND s.device_id = $3`;

export class PgInitiatorDeviceCheck implements InitiatorDeviceCheck {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * `true` kun når BEGGE enhetene finnes i tenanten, har ulik `device_id` og ikke har samme nøkkel (når begge har en). Den initierende enheten kan være nøkkelløs (en tjenesteidentitet): da er ulik id nok. Mangler en av radene er svaret `false`
   * (fail closed: det kan ikke bevises at de er ulike).
   */
  async distinct(tenantId: string, initiatingDeviceId: string, secondDeviceId: string): Promise<boolean> {
    if (initiatingDeviceId === secondDeviceId) return false;
    const result = await withTenantTransaction(this.pool, tenantId, (client) => client.query(INITIATOR_SQL, [tenantId, initiatingDeviceId, secondDeviceId]));
    const row = result.rows[0] as { i_device_id: string | null; i_key: string | null; s_device_id: string | null; s_key: string | null } | undefined;
    if (row === undefined || row.i_device_id === null || row.s_device_id === null || row.i_device_id === row.s_device_id) return false;
    const initiator = keyOf(row.i_key);
    const second = keyOf(row.s_key);
    return !(initiator !== null && second !== null && initiator.fingerprint === second.fingerprint);
  }
}

export interface InitiatorAwareGateExtras {
  readonly initiator: InitiatorDeviceCheck;
  /** Revisjon av initiator-avslaget (`authority.denied`, trinn `approval`, årsak `class_d_v2_second_device_invalid`; faste felt). Best effort. */
  readonly audit?: { write(entry: AuthorityAuditEntry): Promise<void> } | undefined;
  readonly signals?: { emit(signal: AuthoritySignal): void | Promise<void> } | undefined;
  /** Mottar den interne koden `initiator_not_distinct`/`lookup_failed` (kun kode og tenant). */
  readonly onDenied?: ((event: { readonly code: SecondDeviceDenialCode; readonly tenant_id: string }) => void) | undefined;
}

/**
 * MC-7-gaten uendret, pluss ÉN servereid regel: har godkjenningen et andre-enhet-bevis, MÅ den andre enheten være en annen enhet enn den som INITIERTE forespørselen (`identity.device_id` fra det verifiserte grantet). Kontrakten binder ikke forespørrerens
 * enhet (`approvalV2SigningBytes` er uendret og binder kun person, godkjenner og godkjennende enhet), så kravet kan ikke uttrykkes i signaturen uten å endre byte for eksisterende nyttelaster; det håndheves derfor her, etter at MC-7-verifikatoren har sagt ok og
 * FØR engangs-ID-en forbrukes (en nektet godkjenning brenner aldri en nonce). PARTIAL: hovedenheten (signereren) kan være den initierende enheten (en PC som initierer og signerer, med telefonen som andre enhet); det er den andre enheten som må være uavhengig.
 */
export class InitiatorAwareAuthorityV2Gate extends AuthorityV2Gate {
  constructor(options: AuthorityV2GateOptions, private readonly extras: InitiatorAwareGateExtras) {
    super(options);
  }

  override async verifyApproval(request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context): Promise<ApprovalV2Check> {
    const check = await super.verifyApproval(request, identity, toolCall, context);
    if (!check.valid) return check;
    const evidence = check.approval.second_device_evidence;
    if (evidence === null) return check;
    let distinct = false;
    let code: SecondDeviceDenialCode = "initiator_not_distinct";
    try {
      distinct = await this.extras.initiator.distinct(identity.tenant_id, identity.device_id, evidence.device_id);
    } catch {
      distinct = false;
      code = "lookup_failed";
    }
    if (distinct) return check;
    try {
      this.extras.onDenied?.({ code, tenant_id: identity.tenant_id });
    } catch {
      // aldri en avgjørelse
    }
    await this.recordInitiatorDenial(request, identity, toolCall, context);
    return { valid: false, code: "second_device_invalid" };
  }

  private async recordInitiatorDenial(request: AuthorizationRequest, identity: IdentityContext, toolCall: ToolCall, context: ApprovalV2Context): Promise<void> {
    const reasons: readonly ApprovalV2DenialCode[] = ["second_device_invalid"];
    try {
      await this.extras.audit?.write({
        type: AUTHORITY_AUDIT_TYPES.denied, decision: "DENY", reason: approvalV2StoredReason("second_device_invalid"), tenant_id: identity.tenant_id, person_id: identity.person_id, session_id: identity.session_id, device_id: identity.device_id,
        tool_id: toolCall.tool_id, action: toolCall.action, capability_class: toolCall.capability_class,
        payload: authorityAuditPayload({ mode: this.mode, stage: "approval", cls: toolCall.capability_class, policy_version: context.policy_version, contract: "v2", pc1: context.decision.pc1, reasons }),
        ...(request.correlation?.task_id !== undefined ? { task_id: request.correlation.task_id } : {}),
        ...(request.correlation?.trace_id !== undefined ? { trace_id: request.correlation.trace_id } : {})
      });
    } catch {
      // revisjon er best effort (kan aldri endre en avgjørelse)
    }
    try {
      await this.extras.signals?.emit({ kind: "approval_denied", tenant_id: identity.tenant_id, at_ms: Date.now(), code: "second_device_invalid", person_id: identity.person_id, device_id: identity.device_id });
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }
}
