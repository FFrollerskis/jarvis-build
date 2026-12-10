import type pg from "pg";
import {
  AUTHORITY_AUDIT_TYPES,
  EXTERNAL_TENANT_POLICY_TEMPLATE,
  OWNER_DEFAULT_POLICY,
  POLICY_VERSION_MAX,
  authorityPolicyDigest,
  effectiveOrgRoles,
  parseAuthorityPolicy,
  readAuthorityPolicyRow,
  type AuthorityPolicy,
  type AuthorityPolicyRecord,
  type PolicyVersionSource
} from "@jarvis/contracts";
import type {
  ApprovalConsumerV2,
  ApprovalV2ConsumeContext,
  ApprovalV2ConsumeResult,
  ApproverFacts,
  ApproverRegistryV2,
  AuthorityAuditEntry,
  AuthorityAuditWriter,
  AuthorityFacts,
  AuthorityFactsSource
} from "@jarvis/policy";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { assertEd25519PublicKeyPem, fingerprintPem } from "./device-service.ts";
import { postureEvidenceAggSql } from "./device-trust-gate.ts";
import { USABLE_MEMBERSHIP_SQL } from "./identity-service.ts";
import { clipRedacted } from "./secret-scan.ts";

/**
 * WP-MC7 (HF3 MC-7, D-497): Postgres-implementasjonene av portene authority v2 trenger (`@jarvis/policy` har ingen databaseavhengighet). Alt her er DORMANT: ingenting konstrueres før `JARVIS_MC_AUTHORITY_V2` er `observe`/`enforce`
 * (se `apps/api/src/authority-v2-wiring.ts`). Hver lesing/skriving går gjennom `withTenantTransaction` (RLS gjelder), og HVER feil propageres (gaten gjør en kastet feil til DENY: usikkerhet gir aldri ALLOW).
 *
 *   - `PgApproverRegistryV2`: godkjennerens enhet + medlemskap + tillit + epoke i ÉN setning (ingen cache: en endring gjelder ved neste verifisering, i ALLE prosesser).
 *   - `PgApprovalConsumerV2`: engangsforbruket. ÉN betinget INSERT som i SAMME setning (samme øyeblikksbilde) sjekker godkjennerens medlemskap/epoke/organisasjon, enhetens tilstand og nøkkelavtrykk og policyversjonen - TOCTOU lukkes av databasen,
 *     ikke av koden rundt. `nonce` er fortsatt PRIMARY KEY: én engangs-ID, én gang, uansett versjon og tenant.
 *   - `PgAuthorityFacts`: policyen (kontrollsum verifisert ved hver lesing) og forespørrerens roller fra et BRUKBART medlemskap.
 *   - `PgAuthorityAuditWriter`: `authority.*`-revisjon (faste felt) via den ene revisjonsskriveren (`writeAudit`: skanning, redaksjon).
 *   - `AuthorityPolicyService`: seeding/publisering av policyversjoner (append-only) og lesing av status/historikk. Runtime-rollen har KUN SELECT (migrasjon 165, fiks-runde 1, A-F2): både seeding av versjon 1 og publisering av senere versjoner er en admin-/CLI-handling, og `publish` over runtime-poolen gir `insufficient_privilege`.
 *   - `PgPolicyVersionSource`: kilden MC-3 (`SessionGrantService`) binder grants til (kun i `enforce`).
 */

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Godkjennerregisteret
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const REGISTRY_SQL = `SELECT d.device_id, d.tenant_id, d.person_id, d.public_key_pem, d.trust_state, d.device_kind_source,
       ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS posture_evidence,
       pt.person_id AS member_person, pt.status AS member_status, pt.role AS member_role, pt.org_roles AS member_org_roles, pt.limits AS member_limits,
       pt.membership_epoch AS member_epoch,
       COALESCE(pt.valid_from <= now(), true) AS member_started, COALESCE(pt.valid_to > now(), true) AS member_not_expired,
       (SELECT o.lifecycle_state FROM organizations o WHERE o.tenant_id = d.tenant_id) AS lifecycle_state
  FROM devices d
  LEFT JOIN person_tenants pt ON pt.person_id = d.person_id AND pt.tenant_id = d.tenant_id
 WHERE d.device_id = $1 AND d.tenant_id = $2 AND d.revoked_at IS NULL`;

interface RegistryRow {
  device_id: string;
  tenant_id: string;
  person_id: string;
  public_key_pem: string | null;
  trust_state: unknown;
  device_kind_source: unknown;
  posture_evidence: unknown;
  member_person: string | null;
  member_status: string | null;
  member_role: string | null;
  member_org_roles: string[] | null;
  member_limits: unknown;
  member_epoch: string | number | null;
  member_started: boolean;
  member_not_expired: boolean;
  lifecycle_state: string | null;
}

/** `membership_epoch` er en bigint (kommer som tekst fra driveren): kun et trygt heltall >= 1 er en gyldig epoke; alt annet er `null` (ukjent = ikke brukbart). */
function epochOf(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const epoch = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(epoch) && epoch >= 1 ? epoch : null;
}

export class PgApproverRegistryV2 implements ApproverRegistryV2 {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Slår opp godkjennerens enhet OG medlemskap i forespørselens tenant (ÉN setning, ingen cache). En tilbakekalt enhet (`revoked_at`) og en enhet i en annen tenant finnes ikke her (`undefined` = `unknown_device`). En enhet uten gyldig Ed25519-nøkkel får
   * `key: null` (signaturen kan aldri verifiseres). `lifecycle_state` er `null` for en tenant uten organisasjonsprofil (ikke org-styrt).
   */
  async approverFactsFor(deviceId: string, tenantId: string): Promise<ApproverFacts | undefined> {
    const result = await withTenantTransaction(this.pool, tenantId, (client) => client.query(REGISTRY_SQL, [deviceId, tenantId]));
    const row = result.rows[0] as RegistryRow | undefined;
    if (row === undefined) return undefined;
    let key: ApproverFacts["key"] = null;
    let fingerprint: string | null = null;
    if (row.public_key_pem !== null) {
      try {
        key = assertEd25519PublicKeyPem(row.public_key_pem);
        fingerprint = fingerprintPem(row.public_key_pem);
      } catch {
        key = null;
        fingerprint = null;
      }
    }
    const exists = row.member_person !== null;
    return {
      device_id: row.device_id,
      device_tenant_id: row.tenant_id,
      device_person_id: row.person_id,
      key,
      key_fingerprint: fingerprint,
      trust: { state: row.trust_state, device_kind_source: row.device_kind_source, evidence: row.posture_evidence },
      membership: {
        exists,
        status: exists ? row.member_status : null,
        started: exists && row.member_started === true,
        not_expired: exists && row.member_not_expired === true,
        epoch: exists ? epochOf(row.member_epoch) : null,
        roles: exists ? effectiveOrgRoles({ role: row.member_role ?? "", org_roles: row.member_org_roles }) : [],
        limits: exists ? row.member_limits : {},
        lifecycle_state: row.lifecycle_state
      }
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Engangsforbruket
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * ÉN setning (alle delspørringer ser SAMME øyeblikksbilde): (1) `member`: godkjennerens medlemskap er BRUKBART nå (status, vindu, organisasjon) og epoken er den verifikatoren leste (roller, grenser, status og vindu endrer epoken);
 * (2) `device`: enheten er ikke tilbakekalt, eies av godkjenneren, er `trusted` og har SAMME nøkkel (avtrykk); (3) `policy`: policyversjonen er fortsatt den godkjenningen ble bundet til (ingen rad = 0). Raden settes inn KUN når alle tre holder; `ON CONFLICT (nonce)
 * DO NOTHING` gjør engangs-ID-en global. Sluttspørringen gir flaggene fra SAMME øyeblikksbilde, så avslagsårsaken er sammenhengende (ikke en senere lesing).
 *
 * Ingen radlåser: runtime-rollen har bevisst kun SELECT/INSERT på `person_tenants`/`organizations` (minste privilegium, MC-2), og `FOR SHARE` krever UPDATE-rettighet. Garantien er derfor «beslutningen tas på tilstanden i denne setningens øyeblikksbilde»: en endring som
 * er committet FØR setningen starter blir sett (READ COMMITTED), en som committes etter er ordnet ETTER forbruket. Det er samme rekkefølge enhver godkjenning har mot selve utførelsen (forbruk først, så handling), og en lås på medlemskapsraden ville ikke endret det.
 */
const CONSUME_SQL = `WITH
  member AS (
    SELECT pt.membership_epoch FROM person_tenants pt
     WHERE pt.person_id = $9 AND pt.tenant_id = $2 AND pt.membership_epoch = $16::bigint AND ${USABLE_MEMBERSHIP_SQL}
  ),
  device AS (
    SELECT d.device_id FROM devices d
     WHERE d.tenant_id = $2 AND d.device_id = $5 AND d.person_id = $9 AND d.revoked_at IS NULL AND d.public_key_pem IS NOT NULL
       AND d.trust_state = 'trusted' AND encode(sha256(convert_to(d.public_key_pem, 'UTF8')), 'hex') = $17
  ),
  policy AS (
    SELECT 1 AS ok WHERE COALESCE((SELECT max(ap.version) FROM authority_policies ap WHERE ap.tenant_id = $2), 0) = $11::integer
  ),
  ins AS (
    INSERT INTO approvals
      (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at,
       contract_version, policy_version, request_digest, amount_minor, currency, target, approver_epoch)
    SELECT $1::text, $2::text, $3::text, '{}'::jsonb, $5::text, $6::timestamptz, $4::text, $7::text, $8::text, $9::text, $10::timestamptz,
           2, $11::integer, $12::text, $13::bigint, $14::text, $15::text, $16::bigint
     WHERE EXISTS (SELECT 1 FROM member) AND EXISTS (SELECT 1 FROM device) AND EXISTS (SELECT 1 FROM policy)
    ON CONFLICT (nonce) DO NOTHING
    RETURNING nonce
  )
SELECT (SELECT count(*) FROM ins)::int AS inserted,
       EXISTS (SELECT 1 FROM member) AS member_ok,
       EXISTS (SELECT 1 FROM device) AS device_ok,
       EXISTS (SELECT 1 FROM policy) AS policy_ok`;

export class PgApprovalConsumerV2 implements ApprovalConsumerV2 {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Forbruker en v2-godkjenning (se `CONSUME_SQL`). Returnerer `ok: true` kun når raden ble satt inn. Ellers årsaken fra SAMME øyeblikksbilde: enheten (tilstand/nøkkel/eierskap) -> `approver_device_changed`; medlemskapet/epoken/organisasjonen
   * -> `approver_epoch_changed`; policyversjonen -> `policy_version_changed`; ellers var engangs-ID-en brukt (`nonce_already_used`, også når den ble brukt i en ANNEN tenant eller med kontraktsversjon 1). En databasefeil kastes (gaten: `nonce_store_error`).
   */
  async consume(context: ApprovalV2ConsumeContext): Promise<ApprovalV2ConsumeResult> {
    const approval = context.approval;
    if (context.approver_key_fingerprint === null) return { ok: false, code: "approver_device_changed" };
    const result = await withTenantTransaction(this.pool, context.tenant_id, (client) =>
      client.query(CONSUME_SQL, [
        approval.nonce,
        context.tenant_id,
        approval.action,
        approval.tool_id,
        approval.approving_device_id,
        approval.expires_at,
        approval.parameters_hash,
        approval.person_id,
        approval.approver_person_id,
        approval.issued_at,
        approval.policy_version,
        approval.request_digest,
        approval.amount,
        approval.currency,
        approval.target,
        context.approver_epoch,
        context.approver_key_fingerprint
      ])
    );
    const row = result.rows[0] as { inserted: number; member_ok: boolean; device_ok: boolean; policy_ok: boolean } | undefined;
    if (row === undefined) throw new Error("approval_consume_no_result");
    if (row.inserted > 0) return { ok: true };
    if (!row.device_ok) return { ok: false, code: "approver_device_changed" };
    if (!row.member_ok) return { ok: false, code: "approver_epoch_changed" };
    if (!row.policy_ok) return { ok: false, code: "policy_version_changed" };
    return { ok: false, code: "nonce_already_used" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Policy og roller (forespørrer-siden)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const LATEST_POLICY_SQL = "SELECT tenant_id, version, policy, policy_digest FROM authority_policies WHERE tenant_id = $1 ORDER BY version DESC LIMIT 1";
const REQUESTER_ROLES_SQL = `SELECT pt.role, pt.org_roles FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`;

type PolicyRow = { tenant_id: unknown; version: unknown; policy: unknown; policy_digest: unknown };

/** En policyrad som kontrollsum og format er verifisert for, for RIKTIG tenant. `null` = raden er uleselig (feil format, kontrollsum eller tenant): kalleren feiler lukket. */
function verifiedPolicy(row: PolicyRow, tenantId: string): AuthorityPolicyRecord | null {
  const record = readAuthorityPolicyRow(row);
  return record !== null && record.tenant_id === tenantId ? record : null;
}

export class PgAuthorityFacts implements AuthorityFactsSource {
  constructor(private readonly pool: pg.Pool) {}

  /** Gjeldende policy (høyeste versjon) og forespørrerens effektive roller fra et BRUKBART medlemskap (tom liste ellers). Kaster ved databasefeil. */
  async load(tenantId: string, personId: string): Promise<AuthorityFacts> {
    return withTenantTransaction(this.pool, tenantId, async (client): Promise<AuthorityFacts> => {
      const policyResult = await client.query(LATEST_POLICY_SQL, [tenantId]);
      const rolesResult = await client.query(REQUESTER_ROLES_SQL, [personId, tenantId]);
      const policyRow = policyResult.rows[0] as PolicyRow | undefined;
      const record = policyRow === undefined ? null : verifiedPolicy(policyRow, tenantId);
      const memberRow = rolesResult.rows[0] as { role: string; org_roles: string[] | null } | undefined;
      return {
        policy: record,
        policy_unreadable: policyRow !== undefined && record === null,
        requester_roles: memberRow === undefined ? [] : effectiveOrgRoles({ role: memberRow.role, org_roles: memberRow.org_roles })
      };
    });
  }
}

/** Kilden MC-3 binder grants til: den gjeldende policyens versjon, `null` = tenanten har ingen policyrad. En uleselig rad KASTER (MC-3: `policy_version_unavailable`): ingen grants utstedes eller godtas mens policyen er ødelagt. */
export class PgPolicyVersionSource implements PolicyVersionSource {
  constructor(private readonly pool: pg.Pool) {}

  async current(tenantId: string): Promise<number | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query(LATEST_POLICY_SQL, [tenantId]);
      const row = result.rows[0] as PolicyRow | undefined;
      if (row === undefined) return null;
      const record = verifiedPolicy(row, tenantId);
      if (record === null) throw new Error("authority_policy_unreadable");
      return record.version;
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export class PgAuthorityAuditWriter implements AuthorityAuditWriter {
  constructor(private readonly pool: pg.Pool) {}

  async write(entry: AuthorityAuditEntry): Promise<void> {
    await withTenantTransaction(this.pool, entry.tenant_id, (client) =>
      writeAudit(
        client,
        { tenant_id: entry.tenant_id, person_id: entry.person_id, session_id: entry.session_id, device_id: entry.device_id },
        {
          type: entry.type,
          decision: entry.decision,
          reason: entry.reason,
          tool_id: entry.tool_id,
          action: entry.action,
          capability_class: entry.capability_class,
          payload: entry.payload,
          ...(entry.task_id !== undefined ? { task_id: entry.task_id } : {}),
          ...(entry.trace_id !== undefined ? { trace_id: entry.trace_id } : {})
        }
      )
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Policytjenesten
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type PolicyPublishDenial =
  | "policy_invalid"
  | "reason_invalid"
  | "actor_invalid"
  | "tenant_not_found"
  | "version_conflict"
  | "insufficient_privilege"
  | "role_invalid"
  | "version_limit";

export type PolicyPublishOutcome = { readonly ok: true; readonly version: number; readonly supersedes: number | null; readonly policy_digest: string } | { readonly ok: false; readonly code: PolicyPublishDenial };

export interface PolicyPublishInput {
  readonly tenant_id: string;
  /** Policyen (ukjent form: valideres av `parseAuthorityPolicy`). */
  readonly policy: unknown;
  /** Begrunnelsen (1-500 tegn etter trimming; skannes for hemmeligheter før lagring). */
  readonly reason: unknown;
  /** Personen som gjør handlingen (må finnes; skrives som `person:<id>`). */
  readonly actor_person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
}

export type AuthorityPolicyStatus =
  | { readonly state: "none" }
  | { readonly state: "ok"; readonly record: AuthorityPolicyRecord }
  | { readonly state: "unreadable"; readonly version: number | null };

export interface AuthorityPolicyHistoryRow {
  readonly version: number;
  readonly supersedes: number | null;
  readonly created_by: string;
  readonly reason: string;
  readonly created_at: Date;
  readonly policy_digest: string;
  readonly readable: boolean;
}

/** Seeding og publisering. KUN admin-rollen (CLI/migrate-tjenesten) kan skrive: runtime-rollen har ingen INSERT-rettighet (migrasjon 165), så en publisering over en runtime-pool er `insufficient_privilege`. Lesing (status/historikk) virker for begge. Append-only: aldri UPDATE/DELETE. */
export class AuthorityPolicyService {
  constructor(private readonly pool: pg.Pool) {}

  async current(tenantId: string): Promise<AuthorityPolicyStatus> {
    return withTenantTransaction(this.pool, tenantId, async (client): Promise<AuthorityPolicyStatus> => {
      const result = await client.query(LATEST_POLICY_SQL, [tenantId]);
      const row = result.rows[0] as PolicyRow | undefined;
      if (row === undefined) return { state: "none" };
      const record = verifiedPolicy(row, tenantId);
      if (record !== null) return { state: "ok", record };
      const version = typeof row.version === "number" && Number.isInteger(row.version) ? row.version : null;
      return { state: "unreadable", version };
    });
  }

  async history(tenantId: string, limit = 20): Promise<readonly AuthorityPolicyHistoryRow[]> {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query(
        "SELECT tenant_id, version, policy, policy_digest, supersedes, created_by, reason, created_at FROM authority_policies WHERE tenant_id = $1 ORDER BY version DESC LIMIT $2",
        [tenantId, capped]
      );
      return (result.rows as Array<PolicyRow & { supersedes: number | null; created_by: string; reason: string; created_at: Date }>).map((row) => ({
        version: row.version as number,
        supersedes: row.supersedes,
        created_by: row.created_by,
        reason: row.reason,
        created_at: row.created_at,
        policy_digest: row.policy_digest as string,
        readable: verifiedPolicy(row, tenantId) !== null
      }));
    });
  }

  /** Standardpolicyen for seeding: eierens egen tenant = dagens oppførsel (versjon 1 endrer ingenting utenom PC-1); en ekstern organisasjon = malen (roller styrer B/C, klasse D krever v2). */
  static defaultPolicyFor(kind: "owner" | "external"): AuthorityPolicy {
    return kind === "owner" ? OWNER_DEFAULT_POLICY : EXTERNAL_TENANT_POLICY_TEMPLATE;
  }

  /**
   * Publiserer neste versjon (forrige + 1; første = seeding). Ett skritt i én transaksjon: validering -> innsetting (databasevakten kontrollerer versjon og roller; runtime-rollen mangler INSERT-rettighet) -> `authority.policy_published` (faste felt:
   * versjon, forrige, kontrollsum, kontraktsmin; aldri policyinnholdet eller begrunnelsen). To samtidige publiseringer av samme versjon: primærnøkkelen lar kun én vinne (`version_conflict`, prøv igjen).
   */
  async publish(input: PolicyPublishInput): Promise<PolicyPublishOutcome> {
    const parsed = parseAuthorityPolicy(input.policy);
    if (!parsed.ok) return { ok: false, code: "policy_invalid" };
    if (typeof input.reason !== "string" || input.reason.trim().length === 0) return { ok: false, code: "reason_invalid" };
    // «Skann først, kutt etterpå»: begrunnelsen redigeres FØR den kuttes til kolonnens grense.
    const reason = clipRedacted(input.reason.trim(), 500);
    if (reason.length === 0) return { ok: false, code: "reason_invalid" };
    if (typeof input.actor_person_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.actor_person_id)) return { ok: false, code: "actor_invalid" };
    const digest = authorityPolicyDigest(parsed.policy);
    try {
      return await withTenantTransaction(this.pool, input.tenant_id, async (client): Promise<PolicyPublishOutcome> => {
        const actor = await client.query("SELECT 1 FROM people WHERE person_id = $1", [input.actor_person_id]);
        if (actor.rowCount === 0) return { ok: false, code: "actor_invalid" };
        const latest = await client.query("SELECT COALESCE(max(version), 0)::int AS latest FROM authority_policies WHERE tenant_id = $1", [input.tenant_id]);
        const previous = (latest.rows[0] as { latest: number }).latest;
        if (previous >= POLICY_VERSION_MAX) return { ok: false, code: "version_limit" };
        const version = previous + 1;
        const supersedes = previous === 0 ? null : previous;
        await client.query(
          "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)",
          [input.tenant_id, version, JSON.stringify(parsed.policy), digest, `person:${input.actor_person_id}`, reason, supersedes]
        );
        await writeAudit(
          client,
          { tenant_id: input.tenant_id, person_id: input.actor_person_id, ...(input.session_id !== undefined ? { session_id: input.session_id } : {}), ...(input.device_id !== undefined ? { device_id: input.device_id } : {}) },
          {
            type: AUTHORITY_AUDIT_TYPES.policy_published,
            decision: "ALLOW",
            reason: version === 1 ? "policy_seeded" : "policy_published",
            payload: { version, supersedes, policy_digest: digest, contract_min: parsed.policy.approval.contract_min }
          }
        );
        return { ok: true, version, supersedes, policy_digest: digest };
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : "";
      if (code === "23505" || message.includes("authority_policy_version_not_next")) return { ok: false, code: "version_conflict" };
      // 42501 = en pool uten INSERT-rettighet (runtime-rollen): en lukket kode, aldri en rå databasefeil (som kunne sitert tabell- og rollenavn).
      if (code === "42501") return { ok: false, code: "insufficient_privilege" };
      if (message.includes("authority_policy_role_invalid")) return { ok: false, code: "role_invalid" };
      if (code === "23503") return { ok: false, code: "tenant_not_found" };
      throw err;
    }
  }
}
