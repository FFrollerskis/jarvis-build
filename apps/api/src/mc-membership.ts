import type pg from "pg";
import { ExternalTenantInOwnerTenantsError, membershipV2Enabled } from "@jarvis/contracts";
import { assertOwnerTenantsNotExternal, createOrgWriteGate, findBusinessTenantsWithoutOrgProfile, type IdentityServiceOptions, type OrgWriteGate } from "@jarvis/core";

/**
 * WP-MC2 (HF3 MC-2, OS6/OS10/PC-2): oppstarten av organisasjonsmodellen i api- OG worker-prosessen, KUN med `JARVIS_MC_MEMBERSHIP_V2=true` (eksakt; alt annet er AV).
 *
 * AV: ingenting skjer - ingen databaselesing, ingen endring, og alle tre delene under er tomme objekter (som spres inn i `IdentityService`/`ToolGateway`/`ApiDeps` uten effekt), så prosessen er identisk med main.
 * PÅ:
 *   1. VAKTEN (fail closed): en EKSTERN tenant (`organizations.ownership_relation = 'external'`) i `owner_tenants` (`JARVIS_TENANT_ID` + `JARVIS_OWNER_EXTRA_TENANTS`) stopper oppstarten med en tydelig melding (HF3 §16.2/PC-2).
 *      En databasefeil under kontrollen (f.eks. at migrasjon 160 ikke er kjørt) stopper også oppstarten: aldri tolket som «ingen eksterne».
 *   2. Dekningsvarsel: business-tenants uten organisasjonsprofil (opprettet av eldre kode etter migrasjonen) meldes som en advarsel - de oppfører seg som før (ingen profil = ingen livssyklus), og bakfyllingen retter det.
 *   3. `identity`: medlemskap v2 i `IdentityService` (status/gyldighet/livssyklus i autorisasjonssjekken).
 *   4. `gateway`: skriveporten (`orgWriteGate`) i `ToolGateway` - en suspendert/under avvikling organisasjon har ikke skrivetilgang.
 *   5. `api`: åpner de to ekstra feltene i provisjoneringsruten og gir den prosessens owner_tenants til vakten.
 */
export interface McMembershipRuntime {
  readonly enabled: boolean;
  readonly identity: IdentityServiceOptions;
  readonly gateway: { orgWriteGate?: OrgWriteGate };
  readonly api: { orgMembershipV2?: { ownerTenants: readonly string[] } };
}

export const MC_MEMBERSHIP_OFF: McMembershipRuntime = Object.freeze({ enabled: false, identity: Object.freeze({}), gateway: Object.freeze({}), api: Object.freeze({}) });

export interface McMembershipStartupArgs {
  pool: pg.Pool;
  /** Prosessens owner_tenants (samme liste som policy-autoriteten og credentialBinding bruker). */
  ownerTenants: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
}

/** Kaster ved et brudd på vakten eller en databasefeil (kalleren avgjør hva det betyr; `mcMembershipV2OrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startMcMembershipV2(args: McMembershipStartupArgs): Promise<McMembershipRuntime> {
  if (!membershipV2Enabled(args.env ?? process.env)) return MC_MEMBERSHIP_OFF;
  await assertOwnerTenantsNotExternal(args.pool, args.ownerTenants);
  const missing = await findBusinessTenantsWithoutOrgProfile(args.pool);
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  if (missing.length > 0) {
    log({ msg: "mc_membership_v2_business_tenants_without_org_profile", count: missing.length, effect: "ingen_profil_betyr_ingen_livssyklus_som_for", fix: "kjør bakfyllingen (docs/runbooks/WPMC2_ORG_SCHEMA.md)" });
  }
  log({ msg: "mc_membership_v2_enabled", owner_tenants: args.ownerTenants.length, business_tenants_without_profile: missing.length });
  return {
    enabled: true,
    identity: { membershipV2: true },
    gateway: { orgWriteGate: createOrgWriteGate(args.pool) },
    api: { orgMembershipV2: { ownerTenants: args.ownerTenants } }
  };
}

/** Prosess-inngangen (api og worker): et brudd på vakten eller en feil under oppstarten avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function mcMembershipV2OrExit(pool: pg.Pool, ownerTenants: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<McMembershipRuntime> {
  try {
    return await startMcMembershipV2({ pool, ownerTenants, env });
  } catch (err) {
    if (err instanceof ExternalTenantInOwnerTenantsError) {
      console.error(JSON.stringify({ msg: "external_tenant_in_owner_tenants_refusing_to_start", tenants: err.tenants, detail: err.message }));
    } else {
      console.error(JSON.stringify({ msg: "mc_membership_v2_startup_failed_refusing_to_start", detail: err instanceof Error ? err.message : String(err), hint: "er migrasjon 160/161 kjørt? (docs/runbooks/WPMC2_ORG_SCHEMA.md)" }));
    }
    process.exit(1);
  }
}
