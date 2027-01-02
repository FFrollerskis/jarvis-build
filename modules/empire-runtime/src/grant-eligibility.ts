import type pg from "pg";
import { effectiveOrgRoles } from "@jarvis/contracts";
import { withTenantTransaction } from "@jarvis/core";
import type { TierView } from "./store.ts";

/**
 * WP-MCE2: hva databasen sier om én virksomhet og kallerens medlemskap der. Rekkefølgen er ufravikelig: medlemskapet (status + vindu) leses FØRST, med virksomhetens egen tenantkontekst, og uten et
 * brukbart medlemskap leses ingenting annet fra den virksomheten. `JARVIS_OWNER_EXTRA_TENANTS` eller annen konfigurasjon er aldri en kilde til medlemskap.
 */
export interface EntityFacts {
  readonly exists: boolean;
  readonly active: boolean;
  readonly started: boolean;
  readonly not_expired: boolean;
  readonly membership_epoch: number;
  readonly role: string;
  readonly org_roles: readonly string[];
  readonly lifecycle_state: string | null;
  readonly ownership_relation: string | null;
  readonly tenant_kind: string | null;
}

const NO_MEMBERSHIP: EntityFacts = Object.freeze({ exists: false, active: false, started: false, not_expired: false, membership_epoch: 0, role: "", org_roles: [], lifecycle_state: null, ownership_relation: null, tenant_kind: null });

export async function readEntityFacts(pool: pg.Pool, personId: string, entityId: string): Promise<EntityFacts> {
  return withTenantTransaction(pool, entityId, async (client) => {
    const result = await client.query(
      `SELECT status, (valid_from IS NULL OR valid_from <= now()) AS started, (valid_to IS NULL OR valid_to > now()) AS not_expired, role, org_roles, membership_epoch
         FROM person_tenants WHERE person_id = $1 AND tenant_id = $2`,
      [personId, entityId]
    );
    const row = result.rows[0] as { status: string; started: boolean; not_expired: boolean; role: string; org_roles: string[] | null; membership_epoch: string } | undefined;
    if (row === undefined) return NO_MEMBERSHIP;
    const facts: EntityFacts = {
      exists: true,
      active: row.status === "active",
      started: row.started === true,
      not_expired: row.not_expired === true,
      membership_epoch: Number(row.membership_epoch),
      role: row.role,
      org_roles: row.org_roles ?? [],
      lifecycle_state: null,
      ownership_relation: null,
      tenant_kind: null
    };
    // Uten et brukbart medlemskap leses INGENTING mer fra virksomheten, heller ikke profilen.
    if (!membershipUsable(facts)) return facts;
    const organization = await client.query("SELECT o.lifecycle_state, o.ownership_relation, t.kind FROM organizations o JOIN tenants t ON t.tenant_id = o.tenant_id WHERE o.tenant_id = $1", [entityId]);
    const profile = organization.rows[0] as { lifecycle_state: string; ownership_relation: string; kind: string } | undefined;
    return { ...facts, lifecycle_state: profile?.lifecycle_state ?? null, ownership_relation: profile?.ownership_relation ?? null, tenant_kind: profile?.kind ?? null };
  });
}

/** Har kalleren et brukbart medlemskap NÅ (status og gyldighetsvindu)? Det er porten for all videre lesing i virksomheten. */
function membershipUsable(facts: EntityFacts): boolean {
  return facts.exists && facts.active && facts.started && facts.not_expired;
}

export type EntityDenial = "membership_inactive" | "not_a_business" | "external_entity" | "entity_not_active";

/** Medlemskap, deretter organisasjonsprofil på en virksomhetstenant (`tenants.kind = 'business'`), eierforhold og livssyklus. `undefined` = virksomheten kan inngå. */
export function entityDenial(facts: EntityFacts): EntityDenial | undefined {
  if (!membershipUsable(facts)) return "membership_inactive";
  if (facts.lifecycle_state === null || facts.tenant_kind !== "business") return "not_a_business";
  if (facts.ownership_relation !== "owner_controlled") return "external_entity";
  if (facts.lifecycle_state !== "active") return "entity_not_active";
  return undefined;
}

/** Rollen i grantet er bevisinformasjon, aldri en autorisasjon: første typede rolle, ellers «member». */
export function grantRole(facts: EntityFacts): string {
  return effectiveOrgRoles({ role: facts.role, org_roles: facts.org_roles })[0] ?? "member";
}

/** Policyepoken for virksomheten: nyeste authority-policy + nyeste lock-policy (begge append-only og versjonerte) + Company Lock-nivåets monotone revisjonsteller (øker ved hver endring av `organizations.security_tier`). */
export async function readPolicyVersionSum(pool: pg.Pool, entityId: string): Promise<number> {
  return withTenantTransaction(pool, entityId, async (client) => {
    const result = await client.query(
      `SELECT COALESCE((SELECT max(version) FROM authority_policies WHERE tenant_id = $1), 0)::bigint
            + COALESCE((SELECT max(version) FROM org_lock_policies WHERE tenant_id = $1), 0)::bigint
            + COALESCE((SELECT security_tier_revision FROM organizations WHERE tenant_id = $1), 0)::bigint AS total`,
      [entityId]
    );
    return Number((result.rows[0] as { total: string }).total);
  });
}

/** Antall livssyklushendelser for virksomheten (append-only): enhver suspensjon eller gjenåpning øker tallet. */
export async function countLifecycleEvents(pool: pg.Pool, entityId: string): Promise<number> {
  return withTenantTransaction(pool, entityId, async (client) => {
    const result = await client.query("SELECT count(*)::bigint AS total FROM org_lifecycle_events WHERE tenant_id = $1", [entityId]);
    return Number((result.rows[0] as { total: string }).total);
  });
}

const RESTRICTED_RESOURCES: ReadonlySet<string> = new Set(["financial_read", "payment_write", "payroll_system"]);
const RESTRICTED_DATA: ReadonlySet<string> = new Set(["financial_reporting", "payroll_data"]);

/** Merking, ikke en tillatelse: navigasjon kan fortsette, men restricted finans krever fortsatt step-up i virksomheten. */
export function hasRestrictedFinance(inputs: NonNullable<TierView["inputs"]>): boolean {
  return inputs.resources.some((r) => RESTRICTED_RESOURCES.has(r)) || inputs.data_classes.some((d) => RESTRICTED_DATA.has(d));
}
