import type pg from "pg";
import {
  COMPANY_LOCK_AUDIT_TYPES,
  SECURITY_TIERS,
  isSecurityTier,
  isValidTenantIdInput,
  normalizeSecurityTier,
  orgLockPolicyDigest,
  parseOrgLockPolicy,
  readOrgLockPolicyRow,
  type OrgLockPolicy,
  type OrgLockPolicyDenial,
  type SecurityTier
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { LOCK_POLICY_FALLBACK_VERSIONS } from "./company-lock-service.ts";
import { clipRedacted } from "./secret-scan.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K3): ADMIN-banen for Company Lock (ops-CLI på NAS; aldri montert i api eller worker): sette en organisasjons `security_tier` og publisere en lock-policy (versjonert, uforanderlig, KUN strammere enn kode-standarden). Runtime-rollen har kun SELECT på
 * `org_lock_policies`, og tieren er en eier-handling: en kompromittert api/worker kan hverken løsne eller stramme en organisasjon. Hver endring er ÉN transaksjon med revisjon (`company_lock.tier_set` / `company_lock.policy_published`; faste felt, aldri policyinnholdet eller begrunnelsen).
 * En ny policy gjelder FRA NESTE forespørsel (policyen leses ved hver vurdering; kontrollsummen kontrolleres ved HVER lesing). Flagget `JARVIS_MC_COMPANY_LOCK` styrer om koden bruker tier og policy; her kan de forberedes mens flagget er AV.
 */

export type TierOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly from: string | null; readonly to: SecurityTier | null }
  | { readonly ok: false; readonly code: "input_invalid" | "not_found" | "no_organization_profile" | "rejected_by_database" };

export type PublishOutcome =
  | { readonly ok: true; readonly version: number; readonly supersedes: number | null; readonly policy_digest: string }
  | { readonly ok: false; readonly code: "input_invalid" | "reason_invalid" | OrgLockPolicyDenial | "tenant_not_found" | "version_conflict" | "rejected_by_database" };

export interface LockStatus {
  readonly tenant_id: string;
  /** Råverdien i databasen (`null` = ingen tier eller ingen organisasjonsprofil). */
  readonly tier_raw: string | null;
  /** Effektiv tier (en ukjent verdi behandles som `high`; `unknown_tier` sier det). */
  readonly tier_effective: SecurityTier;
  readonly unknown_tier: boolean;
  readonly has_organization_profile: boolean;
  readonly versions: ReadonlyArray<{ readonly version: number; readonly policy_digest: string; readonly created_by: string; readonly created_at: Date; readonly readable: boolean }>;
  /** Gjeldende policy: den siste LESBARE versjonen (en uleselig nyere versjon hoppes over); `null` = ingen lesbar versjon, kode-standarden gjelder. */
  readonly policy: OrgLockPolicy | null;
  /** Versjonen `policy` kommer fra (`null` når kode-standarden gjelder). */
  readonly policy_version: number | null;
}

const ACTOR_RE = /^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$/;
const OPERATOR_ACTOR = "system:operator_cli";
const VERSION_MAX = 2_147_483_647;

export class CompanyLockAdminService {
  constructor(private readonly options: { readonly adminPool: pg.Pool }) {}

  /** Setter (eller fjerner, `null`) organisasjonens tier. Idempotent: `changed: false` når verdien er den samme. Krever en organisasjonsprofil (`organizations`-rad). Revisjon: `company_lock.tier_set` (fra og til). */
  async setTier(input: { readonly tenant_id: string; readonly tier: unknown; readonly by?: string | undefined }): Promise<TierOutcome> {
    const by = input.by ?? OPERATOR_ACTOR;
    if (!isValidTenantIdInput(input.tenant_id) || !(input.tier === null || isSecurityTier(input.tier)) || !ACTOR_RE.test(by)) return { ok: false, code: "input_invalid" };
    const to: SecurityTier | null = input.tier;
    try {
      return await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client): Promise<TierOutcome> => {
        const current = await client.query("SELECT security_tier FROM organizations WHERE tenant_id = $1 FOR UPDATE", [input.tenant_id]);
        if (current.rowCount === 0) {
          const tenant = await client.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [input.tenant_id]);
          return { ok: false, code: tenant.rowCount === 0 ? "not_found" : "no_organization_profile" };
        }
        const from = (current.rows[0] as { security_tier: string | null }).security_tier;
        if (from === to) return { ok: true, changed: false, from, to };
        await client.query("UPDATE organizations SET security_tier = $2 WHERE tenant_id = $1", [input.tenant_id, to]);
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, {
          type: COMPANY_LOCK_AUDIT_TYPES.tier_set, decision: "ALLOW", reason: "tier_set", payload: { from: from === null || isSecurityTier(from) ? from : "unknown", to, by: by.startsWith("person:") ? by : OPERATOR_ACTOR }
        });
        return { ok: true, changed: true, from, to };
      });
    } catch {
      return { ok: false, code: "rejected_by_database" };
    }
  }

  /**
   * Publiserer neste policyversjon (forrige + 1; første = versjon 1). Strengt format og KUN strammere enn kode-standarden (`parseOrgLockPolicy`); begrunnelsen skannes for hemmeligheter FØR den kuttes. Ett skritt i én transaksjon: innsetting (databasevakten kontrollerer
   * versjonstelleren) og revisjon. To samtidige publiseringer: primærnøkkelen lar kun én vinne (`version_conflict`, prøv igjen).
   */
  async publishPolicy(input: { readonly tenant_id: string; readonly policy: unknown; readonly reason: unknown; readonly by?: string | undefined }): Promise<PublishOutcome> {
    const by = input.by ?? OPERATOR_ACTOR;
    if (!isValidTenantIdInput(input.tenant_id) || !ACTOR_RE.test(by)) return { ok: false, code: "input_invalid" };
    const parsed = parseOrgLockPolicy(input.policy);
    if (!parsed.ok) return { ok: false, code: parsed.code };
    if (typeof input.reason !== "string" || input.reason.trim().length === 0) return { ok: false, code: "reason_invalid" };
    const reason = clipRedacted(input.reason.trim(), 500);
    if (reason.length === 0) return { ok: false, code: "reason_invalid" };
    const digest = orgLockPolicyDigest(parsed.policy);
    try {
      return await withTenantTransaction(this.options.adminPool, input.tenant_id, async (client): Promise<PublishOutcome> => {
        const latest = await client.query("SELECT COALESCE(max(version), 0)::int AS latest FROM org_lock_policies WHERE tenant_id = $1", [input.tenant_id]);
        const previous = (latest.rows[0] as { latest: number }).latest;
        if (previous >= VERSION_MAX) return { ok: false, code: "rejected_by_database" };
        const version = previous + 1;
        const supersedes = previous === 0 ? null : previous;
        await client.query(
          "INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)",
          [input.tenant_id, version, JSON.stringify(parsed.policy), digest, by, reason, supersedes]
        );
        await writeAudit(client, { tenant_id: input.tenant_id, person_id: "system" }, {
          type: COMPANY_LOCK_AUDIT_TYPES.policy_published, decision: "ALLOW", reason: version === 1 ? "policy_seeded" : "policy_published", payload: { version, supersedes, policy_digest: digest }
        });
        return { ok: true, version, supersedes, policy_digest: digest };
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : "";
      if (code === "23505" || message.includes("org_lock_policy_version_not_next")) return { ok: false, code: "version_conflict" };
      if (code === "23503") return { ok: false, code: "tenant_not_found" };
      return { ok: false, code: "rejected_by_database" };
    }
  }

  /**
   * Organisasjoner med en tier-verdi UTENFOR vokabularet (fiks-runde 1, A-L3). Vokabular-CHECK-en i migrasjonen er `NOT VALID` når en slik rad fantes ved migreringen: da avvises HVER oppdatering av organisasjonsraden (livssyklus, navn, eier) til `set-tier` har rettet verdien, og koden behandler verdien som `high`.
   * Kun lesing, på tvers av tenanter (admin-banen); ingen automatisk dataendring. Høyst 200 rader; verdien kuttes (den er en opak tekst fra en eier-handling).
   */
  async listInvalidTiers(): Promise<ReadonlyArray<{ readonly tenant_id: string; readonly tier_raw: string }>> {
    const result = await this.options.adminPool.query(
      "SELECT tenant_id, left(security_tier, 40) AS tier_raw FROM organizations WHERE security_tier IS NOT NULL AND security_tier NOT IN ('standard', 'elevated', 'high') ORDER BY tenant_id LIMIT 200"
    );
    return (result.rows as Array<{ tenant_id: string; tier_raw: string }>).map((row) => ({ tenant_id: row.tenant_id, tier_raw: row.tier_raw }));
  }

  /** Gjeldende tier og policy med kontrollsum-sjekk for HVER versjon (en uleselig versjon vises; den siste LESBARE versjonen gjelder i drift, kode-standarden kun hvis ingen av de nyeste er lesbare). Kun lesing. */
  async status(tenantId: string): Promise<LockStatus | null> {
    if (!isValidTenantIdInput(tenantId)) return null;
    return withTenantTransaction(this.options.adminPool, tenantId, async (client) => {
      const tenant = await client.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantId]);
      if (tenant.rowCount === 0) return null;
      const org = await client.query("SELECT security_tier FROM organizations WHERE tenant_id = $1", [tenantId]);
      const tierRaw = org.rowCount === 0 ? null : ((org.rows[0] as { security_tier: string | null }).security_tier);
      const normalized = normalizeSecurityTier(tierRaw);
      const rows = (await client.query("SELECT tenant_id, version, policy, policy_digest, created_by, created_at FROM org_lock_policies WHERE tenant_id = $1 ORDER BY version", [tenantId])).rows as Array<{
        tenant_id: string; version: number; policy: unknown; policy_digest: string; created_by: string; created_at: Date
      }>;
      const versions = rows.map((row) => ({ version: row.version, policy_digest: row.policy_digest, created_by: row.created_by, created_at: row.created_at, readable: readOrgLockPolicyRow(row) !== null }));
      // Samme regel som tjenesten i drift (`readContextOn`): den siste LESBARE versjonen blant de nyeste gjelder.
      let current: ReturnType<typeof readOrgLockPolicyRow> = null;
      for (const row of [...rows].reverse().slice(0, LOCK_POLICY_FALLBACK_VERSIONS)) {
        current = readOrgLockPolicyRow(row);
        if (current !== null) break;
      }
      return { tenant_id: tenantId, tier_raw: tierRaw, tier_effective: normalized.tier, unknown_tier: normalized.unknown, has_organization_profile: org.rowCount !== 0, versions, policy: current?.policy ?? null, policy_version: current?.version ?? null };
    });
  }
}

/** Tierne en operatør kan velge (for hjelpetekst og CLI-validering). */
export const SETTABLE_TIERS: readonly SecurityTier[] = SECURITY_TIERS;
