import type pg from "pg";
import {
  evaluateGrantTrust,
  type AuthStrength,
  type DeviceTrustFacts,
  type DeviceTrustPolicy,
  type GrantTrustVerdict
} from "@jarvis/contracts";

/**
 * WP-MC4a (HF3 MC-4 del a): GRENSEN mellom device trust og de stedene som håndhever den (`authorizeProvenDevice`, `SessionGrantService.issueOn`/`verify`, `OrgSessionService.switchOrg`, `PgDeviceRegistry.approverFor`). Alle tar en `DeviceTrustGate`
 * (valgfri: UTEN den kjører koden nøyaktig som main, ingen ekstra lesing, ingen ny SQL). `DeviceTrustService` er den eneste implementasjonen i produksjon.
 *
 * Faktaene leses PÅ KALLERENS transaksjonsklient, ETTER at kalleren har låst enhetsraden (`lockDeviceKeyOn`, `FOR UPDATE`): en samtidig endring av tilstanden venter på låsen og kan aldri smette mellom lesingen og skrivingen
 * (samme begrunnelse som D-131b for nøkkelen og WP-S1 for typen). `verify` har ingen radlås og leser derfor alt i ÉN setning (se `SessionGrantService`).
 */
export type DeviceTrustEnforcementMode = "observe" | "enforce";

export interface DeviceTrustRef {
  readonly tenant_id: string;
  readonly device_id: string;
}

export interface DeviceTrustGate {
  /** `observe`: beregn og revider, aldri nekt. `enforce`: nekt (fail closed). `off` finnes ikke her: AV betyr at ingen gate konstrueres. */
  readonly mode: DeviceTrustEnforcementMode;
  readonly policy: DeviceTrustPolicy;
  /** Tilstand, typekilde og lagret evidens for enheten, i ÉN setning. `null` = enheten finnes ikke (eller er usynlig under RLS): kalleren behandler det som `revoked` (fail closed). */
  readFactsOn(client: pg.PoolClient, ref: DeviceTrustRef): Promise<DeviceTrustFacts | null>;
}

/**
 * Lagret evidens som ÉN jsonb-liste (høyst 15 rader per enhet: én per (type, kilde)), til bruk i en delspørring i SAMME setning som resten av lesingen. `tenantRef`/`deviceRef` er SQL-uttrykk (kolonnereferanser) satt av koden,
 * aldri brukerdata.
 */
export function postureEvidenceAggSql(tenantRef: string, deviceRef: string): string {
  return `(SELECT COALESCE(jsonb_agg(jsonb_build_object('evidence_kind', e.evidence_kind, 'value', e.value, 'source', e.source,
                'observed_at_ms', (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint, 'expires_at_ms', (EXTRACT(EPOCH FROM e.expires_at) * 1000)::bigint) ORDER BY e.evidence_kind, e.source), '[]'::jsonb)
           FROM device_posture_evidence e WHERE e.tenant_id = ${tenantRef} AND e.device_id = ${deviceRef})`;
}

const FACTS_SQL = `SELECT d.trust_state, d.device_kind_source, ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS posture_evidence
  FROM devices d WHERE d.tenant_id = $1 AND d.device_id = $2`;

/** Leser faktaene på en eksisterende klient (se filhodet). Raden er allerede låst av kalleren der det finnes en lås. */
export async function readDeviceTrustFactsOn(client: pg.PoolClient, ref: DeviceTrustRef): Promise<DeviceTrustFacts | null> {
  const result = await client.query(FACTS_SQL, [ref.tenant_id, ref.device_id]);
  const row = result.rows[0] as { trust_state: unknown; device_kind_source: unknown; posture_evidence: unknown } | undefined;
  return row === undefined ? null : { state: row.trust_state, device_kind_source: row.device_kind_source, evidence: row.posture_evidence };
}

/** Tilstanden når enheten ikke kan leses: den strengeste (`revoked`) og uten evidens. */
export const UNREADABLE_DEVICE_FACTS: DeviceTrustFacts = Object.freeze({ state: "revoked", device_kind_source: null, evidence: Object.freeze([]) });

/** Vedtaket for ett grant med denne styrken. Fail closed: manglende fakta er `revoked`. */
export function gateVerdict(gate: Pick<DeviceTrustGate, "policy">, facts: DeviceTrustFacts | null, authStrength: unknown, nowMs: number): GrantTrustVerdict {
  return evaluateGrantTrust(facts ?? UNREADABLE_DEVICE_FACTS, authStrength, nowMs, gate.policy);
}

export type DeviceTrustSurface = "issue" | "verify" | "switch" | "approver";

const KNOWN_STATES: readonly string[] = ["trusted", "limited", "revoked"];
const KNOWN_STRENGTHS: readonly string[] = ["passive", "active", "signed"];
const KNOWN_REASONS: readonly string[] = ["device_trust_limited", "device_trust_revoked", "device_posture_missing", "device_posture_stale"];

/**
 * Nyttelasten i `device.trust_would_deny` (observe) og `device.trust_denied` (enforce): KUN faste koder og tall. Verdier som ikke er kjente koder blir `unknown` (aldri en rå databaseverdi i revisjonen). Aldri token, nøkkel, enhets-id
 * eller versjonsstrenger: raden bærer enheten i `device_id`-kolonnen som alle andre revisjonsrader.
 */
export function trustAuditPayload(mode: DeviceTrustEnforcementMode, surface: DeviceTrustSurface, facts: DeviceTrustFacts | null, authStrength: unknown, verdict: GrantTrustVerdict): Record<string, unknown> {
  const state = typeof facts?.state === "string" && KNOWN_STATES.includes(facts.state) ? facts.state : "unknown";
  const strength = typeof authStrength === "string" && KNOWN_STRENGTHS.includes(authStrength) ? (authStrength as AuthStrength) : "unknown";
  const reason = verdict.evaluation.reason !== null && KNOWN_REASONS.includes(verdict.evaluation.reason) ? verdict.evaluation.reason : "unknown";
  return { mode, surface, state, requested_strength: strength, class: verdict.class, decision: verdict.evaluation.decision, reason };
}
