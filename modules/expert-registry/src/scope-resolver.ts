import type pg from "pg";
import { USABLE_MEMBERSHIP_SQL, withTenantTransaction } from "@jarvis/core";
import { RouterCallerSchema, type PackScopeRef, type RouterCaller } from "./expertise-adapter.ts";
import type { ScopeCheck, ScopeResolver } from "./ports.ts";

/**
 * WP-EX0b (X07/PC4): `ScopeResolver` mot Postgres, INTERIM organisasjon = tenant. Registeret eier ingen identitet, ACL, credential eller tier: refene i pakken er ugjennomsiktige og løses her mot det Mission Control allerede eier
 * (tenanten, `business_units`, `person_tenants`). Brukbart medlemskap avgjøres av den ENE eksisterende betingelsen (`USABLE_MEMBERSHIP_SQL`, den samme som autoritetsfaktaene og enhetsinnrulleringen bruker), aldri en egen tolkning.
 * Hvert oppslag kjører i `withTenantTransaction` (RLS) OG har eksplisitt `tenant_id`. Leser aldri tier. Scope-arten som ikke kan løses i denne leveransen og `restricted`-tilgang løses aldri.
 */
const REF_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const COMPANY = "company:";
const BU = "bu:";
const USER = "user:";

export const companyRefOf = (tenantId: string): string | null => (REF_ID.test(tenantId) ? `${COMPANY}${tenantId}` : null);

const idOf = (ref: string | null, prefix: string): string | null => {
  if (ref === null || !ref.startsWith(prefix)) return null;
  const id = ref.slice(prefix.length);
  return REF_ID.test(id) ? id : null;
};

const NOT_OK: ScopeCheck = Object.freeze({ ok: false, code: "scope_unresolvable" });
const OK: ScopeCheck = Object.freeze({ ok: true });

export class PgScopeResolver implements ScopeResolver {
  constructor(private readonly pool: pg.Pool) {}

  async resolve(tenantId: string, scope: PackScopeRef): Promise<ScopeCheck> {
    const company = companyRefOf(tenantId);
    if (company === null) return NOT_OK;
    switch (scope.kind) {
      case "global":
        // en rad i den registrerende tenanten, synlig kun der (ingen kryss-tenant-lesevei)
        return OK;
      case "company":
        return scope.owner_ref === company && scope.company_ref === company ? OK : NOT_OK;
      case "business_unit": {
        const bu = idOf(scope.owner_ref, BU);
        if (bu === null || scope.company_ref !== company) return NOT_OK;
        return (await this.businessUnitExists(tenantId, bu)) ? OK : NOT_OK;
      }
      case "restricted":
        // tilgangsreferansen er ugjennomsiktig og lagres uløst; resolveren gir aldri `restricted_access_refs`
        return scope.owner_ref === company && scope.company_ref === company && scope.access_ref !== null ? OK : NOT_OK;
      case "private": {
        const person = idOf(scope.owner_ref, USER);
        if (person === null) return NOT_OK;
        if (scope.company_ref !== null && scope.company_ref !== company) return NOT_OK;
        return (await this.usableMember(tenantId, person)) ? OK : NOT_OK;
      }
      default:
        // den scope-arten som krever en organisasjonskatalog som ikke finnes ennå (og enhver ukjent art): lukket
        return NOT_OK;
    }
  }

  async routerCallerFor(tenantId: string, personId: string): Promise<RouterCaller> {
    const company = companyRefOf(tenantId);
    const member = company !== null && REF_ID.test(personId) && (await this.usableMember(tenantId, personId));
    // BU-medlemskap har ingen kilde ennå (business_units er en dormant struktur): `bu_refs` er tom (fail closed), `restricted_access_refs` er alltid tom.
    return RouterCallerSchema.parse({
      user_ref: member ? `${USER}${personId}` : null,
      company_ref: member ? company : null,
      empire_ref: null,
      bu_refs: [],
      restricted_access_refs: [],
      step_up_satisfied: false
    });
  }

  private async usableMember(tenantId: string, personId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const r = await client.query(`SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL} LIMIT 1`, [personId, tenantId]);
      return (r.rowCount ?? 0) > 0;
    });
  }

  private async businessUnitExists(tenantId: string, businessUnitId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const r = await client.query("SELECT 1 FROM business_units bu WHERE bu.tenant_id = $1 AND bu.business_unit_id = $2 AND bu.status = 'active' LIMIT 1", [tenantId, businessUnitId]);
      return (r.rowCount ?? 0) > 0;
    });
  }
}
