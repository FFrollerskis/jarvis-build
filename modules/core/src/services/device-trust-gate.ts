import type pg from "pg";
import {
  DEVICE_TRUST_AUDIT_TYPES,
  evaluateGrantTrust,
  isDeviceTrustDenialReason,
  type ActionRiskClass,
  type AuthStrength,
  type DeviceTrustDenialReason,
  type DeviceTrustFacts,
  type DeviceTrustPolicy,
  type GrantTrustVerdict
} from "@jarvis/contracts";
import { writeAudit, type AuditEntry, type AuditSubject } from "./audit-writer.ts";

/**
 * WP-MC4a (HF3 MC-4 del a): GRENSEN mellom device trust og de stedene som håndhever den (`authorizeProvenDevice`, `SessionGrantService.issueOn`/`verify`, `OrgSessionService.switchOrg`, `DeviceEnrollmentService.enroll` (device_proof), `PgDeviceRegistry.approverFor`: PARTIAL, MC-7). Alle tar en `DeviceTrustGate`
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

/** `enroll` (fiks-runde 1, B-H1): en `device_proof`-innrulling (å vitne for en enhet med en signert utfordring er klasse D). `approver` er reservert for MC-7 (klasse D-godkjenninger). */
export type DeviceTrustSurface = "issue" | "verify" | "switch" | "enroll" | "approver";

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

/** Utfallet av én vurdering mot gaten: `reason` er den INTERNE årsaken (aldri til klienten) og er kun meningsfull når `allowed` er usann; `payload` er den faste revisjonsnyttelasten. */
export interface TrustCheck {
  readonly allowed: boolean;
  readonly reason: DeviceTrustDenialReason;
  readonly cls: ActionRiskClass;
  readonly payload: Record<string, unknown>;
}

/** ÉN vurdering for alle flater (utstedelse, verify, switch). Fail closed: en årsak som ikke er en kjent kode blir `device_trust_revoked`. */
export function trustCheck(gate: Pick<DeviceTrustGate, "mode" | "policy">, facts: DeviceTrustFacts | null, authStrength: unknown, nowMs: number, surface: DeviceTrustSurface): TrustCheck {
  const verdict = gateVerdict(gate, facts, authStrength, nowMs);
  const raw = verdict.evaluation.reason;
  return {
    allowed: verdict.allowed,
    reason: isDeviceTrustDenialReason(raw) ? raw : "device_trust_revoked",
    cls: verdict.class,
    payload: trustAuditPayload(gate.mode, surface, facts, authStrength, verdict)
  };
}

/**
 * Kastes fra `SessionGrantService.issueOn` i `enforce` når enhetens tillit ikke tillater et grant med denne styrken. Utstedelsen er nektet FØR noe er skrevet (kalleren ruller transaksjonen tilbake og reviderer avslaget i en egen transaksjon).
 * `reason` er den INTERNE årsaken (klienten får `reauthorization_required`), `audit` den faste nyttelasten (kun koder). Uten gate kastes den aldri, så main sin sti er uendret.
 */
export class DeviceTrustIssueDenied extends Error {
  constructor(readonly reason: DeviceTrustDenialReason, readonly audit: Record<string, unknown>) {
    super(`device_trust_issue_denied: ${reason}`);
    this.name = "DeviceTrustIssueDenied";
  }
}

export interface TrustIssueSubject {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
  readonly session_id: string;
  readonly auth_strength: unknown;
  readonly surface: "issue" | "switch";
}

/**
 * Utstedelsesgrensen: leser faktaene PÅ kallerens transaksjonsklient (kalleren har låst enhetsraden med `lockDeviceKeyOn`, så en samtidig endring venter) og vurderer. `enforce`: kaster `DeviceTrustIssueDenied` (ingenting er skrevet).
 * `observe`: skriver `device.trust_would_deny` (decision ALLOW: autorisasjonen gis, raden er en observasjon) og fortsetter uendret.
 */
export async function checkTrustOnIssue(client: pg.PoolClient, gate: DeviceTrustGate, subject: TrustIssueSubject, nowMs: number): Promise<void> {
  const facts = await gate.readFactsOn(client, { tenant_id: subject.tenant_id, device_id: subject.device_id });
  const check = trustCheck(gate, facts, subject.auth_strength, nowMs, subject.surface);
  if (check.allowed) return;
  if (gate.mode === "enforce") throw new DeviceTrustIssueDenied(check.reason, check.payload);
  await writeTrustObservation(
    client,
    { tenant_id: subject.tenant_id, person_id: subject.person_id, session_id: subject.session_id, device_id: subject.device_id },
    { type: DEVICE_TRUST_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: check.reason, payload: check.payload }
  );
}

let observationFailures = 0;

/** Antall `observe`-observasjoner (`device.trust_would_deny`) som ikke kunne skrives siden prosessen startet (kun en teller; aldri verdier). Se `writeTrustObservation`. */
export function trustObservationFailureCount(): number {
  return observationFailures;
}

/**
 * Fiks-runde 1 (B-L2): `observe` skal ikke endre atferd. En observasjonsrad (`device.trust_would_deny`) skrives derfor BEST EFFORT inne i et SAVEPOINT på kallerens transaksjon: en feil i revisjonsskrivingen (trigger, lås, disk) rulles tilbake til savepointet, telles
 * (`trustObservationFailureCount`) og SVELGES, så utstedelse, `verify` og innrulling gir det samme svaret som med flagget AV. (En feil i en Postgres-transaksjon kan ikke fanges i JS uten savepoint; uten det ville transaksjonen vært ugyldig for resten av kallet.)
 * Gjelder KUN `observe`-observasjoner: `enforce` skriver `device.trust_denied` uten savepoint (en nektelse som ikke kan revideres skal ikke gi mer tillit; feilen går videre og avviser kallet). Returnerer om raden ble skrevet.
 */
export async function writeTrustObservation(client: pg.PoolClient, subject: AuditSubject, entry: AuditEntry): Promise<boolean> {
  try {
    await client.query("SAVEPOINT jarvis_trust_observation");
  } catch {
    // Transaksjonen er allerede ugyldig (ikke vår feil): la neste setning i kallerens kode feile høyt som før.
    observationFailures += 1;
    return false;
  }
  try {
    await writeAudit(client, subject, entry);
    await client.query("RELEASE SAVEPOINT jarvis_trust_observation");
    return true;
  } catch {
    observationFailures += 1;
    try {
      await client.query("ROLLBACK TO SAVEPOINT jarvis_trust_observation");
      await client.query("RELEASE SAVEPOINT jarvis_trust_observation");
    } catch {
      // kan ikke rulle tilbake: transaksjonen er ugyldig, og neste setning feiler høyt (aldri en stille «alt i orden»)
    }
    return false;
  }
}

/**
 * Begrenser observe-revisjonen i `verify` (kalles ved HVER forespørsel): samme (tenant, enhet, klasse, årsak) skrives høyst én gang pr vindu pr prosess. Kun i minnet, begrenset størrelse (eldste byttes ut): dedupen er en støydemper, aldri
 * en sikkerhetsgrense (en tapt oppføring gir bare én revisjonsrad til). Bærer ingen hemmeligheter: nøkkelen er id-er og faste koder.
 */
export class TrustAuditDedupe {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs: number = 5 * 60_000, private readonly maxEntries: number = 2_048) {}

  /** `true` = skriv raden (første gang i vinduet, eller vinduet er utløpt). */
  shouldWrite(key: string, nowMs: number): boolean {
    const at = this.seen.get(key);
    if (at !== undefined && nowMs - at >= 0 && nowMs - at < this.ttlMs) return false;
    this.seen.delete(key);
    this.seen.set(key, nowMs);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return true;
  }
}
