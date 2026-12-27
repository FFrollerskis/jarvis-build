import type pg from "pg";
import { ExternalTenantInOwnerTenantsError, MC_MEMBERSHIP_V2_SWITCH, assertGuardSwitches, membershipV2Enabled } from "@jarvis/contracts";
import {
  assertOwnerTenantsNotExternal, createOrgWriteGate, findBusinessTenantsWithoutOrgProfile, setBusinessTenantCatalogFilter, setOrgDirectWritePort, type IdentityServiceOptions, type OrgWriteGate
} from "@jarvis/core";

/**
 * WP-MC2 (HF3 MC-2, OS6/OS10/PC-2): oppstarten av organisasjonsmodellen i api- OG worker-prosessen, KUN med `JARVIS_MC_MEMBERSHIP_V2=true` (eksakt; `false`, tom og usatt er AV; alt annet stopper oppstarten, WP-SECFIX8).
 *
 * AV: ingenting skjer - ingen databaselesing, ingen endring, og alle tre delene under er tomme objekter (som spres inn i `IdentityService`/`ToolGateway`/`ApiDeps` uten effekt), så prosessen er identisk med main.
 * ADVARSEL (AV = main): med flagget AV kjøres INGEN vakt mot en ekstern tenant i `owner_tenants`. Å slå flagget AV for å rulle tilbake fjerner vakten (docs/runbooks/WPMC2_ORG_SCHEMA.md §10); fjern da eksterne tenanter fra `JARVIS_OWNER_EXTRA_TENANTS`.
 * PÅ:
 *   1. VAKTEN (fail closed): en EKSTERN tenant (`organizations.ownership_relation = 'external'`) i `owner_tenants` (`JARVIS_TENANT_ID` + `JARVIS_OWNER_EXTRA_TENANTS`) stopper oppstarten med en tydelig melding (HF3 §16.2/PC-2).
 *      En databasefeil under kontrollen (f.eks. at migrasjon 160 ikke er kjørt) stopper også oppstarten: aldri tolket som «ingen eksterne».
 *   2. Dekningsvarsel: business-tenants uten organisasjonsprofil (opprettet av eldre kode etter migrasjonen) meldes som en advarsel - de oppfører seg som før (ingen profil = ingen livssyklus), og bakfyllingen retter det.
 *   3. `identity`: medlemskap v2 i `IdentityService` (status/gyldighet/livssyklus i autorisasjonssjekken) og i klasse D-godkjenneren og enhetsregistreringen (`PgDeviceRegistry`, `DeviceEnrollmentService`; main.ts og worker-main.ts spreder det samme objektet).
 *   4. `gateway`: skriveporten (`orgWriteGate`) i `ToolGateway` - en suspendert/under avvikling organisasjon har ikke skrivetilgang.
 *   5. `api`: åpner de to ekstra feltene i provisjoneringsruten, gir den prosessens owner_tenants til vakten, og gir `/tasks/submit` SAMME skriveport.
 *   6. Tenant-katalogen (`listBusinessTenantIds`, M2b): et filter med samme avgjørelse som skriveporten utelater organisasjoner uten skrivetilgang fra business-sveipene (som skriver direkte uten om ToolGateway). Webhooks, chat- og minnepersistens
 *      stenges av punkt 7; øvrige direkte skrivere (uten port) står i inventaret.
 *   7. Direkte skrivere (WP-MC9 del d): en prosessglobal skriveport i core (`setOrgDirectWritePort`) med samme avgjørelse, for webhooks, chat- og minnepersistens (runbook WPMC9; inventaret i `wpmc9d-direct-writers`).
 */
export interface McMembershipRuntime {
  readonly enabled: boolean;
  readonly identity: IdentityServiceOptions;
  readonly gateway: { orgWriteGate?: OrgWriteGate };
  readonly api: { orgMembershipV2?: { ownerTenants: readonly string[]; orgWriteGate?: OrgWriteGate } };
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
  const env = args.env ?? process.env;
  // WP-SECFIX8: en skrivefeil i flagget stopper oppstarten (vakten mot eksterne tenanter skal ikke forsvinne stille).
  assertGuardSwitches(env, [MC_MEMBERSHIP_V2_SWITCH]);
  if (!membershipV2Enabled(env)) return MC_MEMBERSHIP_OFF;
  await assertOwnerTenantsNotExternal(args.pool, args.ownerTenants);
  const missing = await findBusinessTenantsWithoutOrgProfile(args.pool);
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  if (missing.length > 0) {
    log({ msg: "mc_membership_v2_business_tenants_without_org_profile", count: missing.length, effect: "ingen_profil_betyr_ingen_livssyklus_som_for", fix: "kjør bakfyllingen (docs/runbooks/WPMC2_ORG_SCHEMA.md)" });
  }
  log({ msg: "mc_membership_v2_enabled", owner_tenants: args.ownerTenants.length, business_tenants_without_profile: missing.length });
  // ÉN port (samme avgjørelse) for verktøykall, `/tasks/submit` og tenant-katalogen: en organisasjon uten skrivetilgang, eller en tilstand som ikke kan leses (fail closed), utelates fra sveipene.
  const orgWriteGate = createOrgWriteGate(args.pool);
  setBusinessTenantCatalogFilter(async (tenantId) => !(await orgWriteGate(tenantId)).denied);
  // WP-MC9 del d: SAMME port for de direkte skriverne (webhooks, chat- og minnepersistens), som ikke går gjennom ToolGateway.
  setOrgDirectWritePort({ pool: args.pool, gate: orgWriteGate });
  return {
    enabled: true,
    identity: { membershipV2: true },
    gateway: { orgWriteGate },
    api: { orgMembershipV2: { ownerTenants: args.ownerTenants, orgWriteGate } }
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
