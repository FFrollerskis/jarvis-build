// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { ExternalTenantInOwnerTenantsError } from "@jarvis/contracts";
import {
  BusinessTenantProvisioningError, previewBusinessTenant, provisionBusinessTenant,
  type BusinessTenantPlan, type BusinessTenantProvisioningReport, type ProvisionBusinessTenantInput, type ProvisionBusinessTenantOwner
} from "@jarvis/core";

/**
 * WP-D2 (JARVIS-044/Q-48): selve CLI-logikken for å opprette en bedrifts-tenant på NAS, skilt fra prosess-inngangen
 * (`provision-business-tenant-main.ts`) slik at den kan testes uten å starte en prosess. Autoriteten er den samme som for `enroll-ticket`
 * (D-131): en EKSPLISITT eier-handling på eierens egen maskin med admin-databasetilgang - ikke en nettverksrute.
 *
 * Sikkerhet: UTEN `--confirm <tenant_id>` er kjøringen en DRY-RUN (viser planen, skriver ingenting). `--confirm` må være NØYAKTIG tenant-id-en
 * planen viste (typet bekreftelse, som i dashbord-ruten). Ukjente flagg avvises. Ingen hemmeligheter leses eller skrives.
 *
 * WP-MC2 (HF3 MC-2, KUN med JARVIS_MC_MEMBERSHIP_V2=true, `options.membershipV2`): fem ekstra, valgfrie flagg - `--tenant-owner <person_id>` (tenantens eier; en ANNEN person enn plattformeieren gir en EKSTERN organisasjon),
 * `--tenant-owner-name` (oppretter personen hvis den mangler), `--legal-name`, `--registration-id` og `--jurisdiction`. Uten flagget avvises de FØR noe annet skjer, og kommandoen er nøyaktig som før.
 */
export interface ProvisionCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface ProvisionCliArgs {
  name?: string;
  slug?: string;
  confirm?: string;
  /** WP-MC2 (kun med flagget). */
  "tenant-owner"?: string;
  "tenant-owner-name"?: string;
  "legal-name"?: string;
  "registration-id"?: string;
  jurisdiction?: string;
}

export interface ProvisionCliOptions {
  /** `true` KUN når JARVIS_MC_MEMBERSHIP_V2 er på (prosess-inngangen leser flagget). Utelatt/false = nøyaktig dagens CLI. */
  membershipV2?: boolean | undefined;
  /** Prosessens owner_tenants (vakten mot en ekstern tenant i owner_tenants). */
  ownerTenants?: readonly string[] | undefined;
}

const FLAGS = new Set(["name", "slug", "confirm"]);
const MC_FLAGS = new Set(["tenant-owner", "tenant-owner-name", "legal-name", "registration-id", "jurisdiction"]);

export class ProvisionCliUsageError extends Error {}

export function parseProvisionCliArgs(argv: readonly string[], options: { membershipV2?: boolean | undefined } = {}): ProvisionCliArgs {
  const mc = options.membershipV2 === true;
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (!token.startsWith("--")) throw new ProvisionCliUsageError(`uventet argument «${token}»`);
    const key = token.slice(2);
    if (MC_FLAGS.has(key) && !mc) throw new ProvisionCliUsageError(`--${key} krever JARVIS_MC_MEMBERSHIP_V2=true (organisasjonsmodellen er av)`);
    if (!FLAGS.has(key) && !(mc && MC_FLAGS.has(key))) {
      throw new ProvisionCliUsageError(`ukjent flagg --${key} (gyldige: --name, --slug, --confirm${mc ? ", --tenant-owner, --tenant-owner-name, --legal-name, --registration-id, --jurisdiction" : ""})`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new ProvisionCliUsageError(`--${key} mangler verdi`);
    if (key in out) throw new ProvisionCliUsageError(`--${key} er oppgitt flere ganger`);
    out[key] = value;
    i += 1;
  }
  if (out["tenant-owner-name"] !== undefined && out["tenant-owner"] === undefined) {
    throw new ProvisionCliUsageError("--tenant-owner-name krever --tenant-owner (visningsnavnet gjelder den eksplisitte eieren)");
  }
  return out as ProvisionCliArgs;
}

/** WP-MC2: de valgfrie MC-feltene som tjenestens input. Eier utelatt = plattformeieren selv (som før); en annen person = EKSTERN organisasjon. */
function mcInput(args: ProvisionCliArgs, owner: ProvisionBusinessTenantOwner): Pick<ProvisionBusinessTenantInput, "tenant_owner" | "legal"> {
  const legal = {
    ...(args["legal-name"] !== undefined ? { legal_name: args["legal-name"] } : {}),
    ...(args["registration-id"] !== undefined ? { registration_id: args["registration-id"] } : {}),
    ...(args.jurisdiction !== undefined ? { jurisdiction: args.jurisdiction } : {})
  };
  return {
    tenant_owner: { person_id: args["tenant-owner"] ?? owner.owner_person_id, ...(args["tenant-owner-name"] !== undefined ? { display_name: args["tenant-owner-name"] } : {}) },
    ...(Object.keys(legal).length > 0 ? { legal } : {})
  };
}

const RELATION_LABEL = { owner_controlled: "eier-kontrollert", external: "EKSTERN" } as const;

function printPlan(io: ProvisionCliIo, plan: BusinessTenantPlan): void {
  io.out("");
  io.out("Plan (ingenting er skrevet ennå):");
  io.out(`  tenant_id:  ${plan.tenant_id}`);
  io.out(`  navn:       ${plan.name}`);
  io.out(`  type:       ${plan.kind}`);
  io.out(`  spaces:     ${plan.memory_spaces.join(", ")}`);
  io.out(`  eier-rolle: ${plan.owner_role}`);
  if (plan.org !== undefined) {
    io.out(`  organisasjon: relasjon=${RELATION_LABEL[plan.org.relation]} eier=${plan.org.tenant_owner_person_id}${plan.org.tenant_owner_display_name !== undefined ? ` (${plan.org.tenant_owner_display_name})` : ""}`);
    const legal = plan.org.legal;
    if (legal.legal_name !== undefined || legal.registration_id !== undefined || legal.jurisdiction !== undefined) {
      io.out(`  juridisk identitet: navn=${legal.legal_name ?? "-"} registreringsnr=${legal.registration_id ?? "-"} jurisdiksjon=${legal.jurisdiction ?? "-"}`);
    }
    if (plan.org.relation === "external") {
      io.out("  ADVARSEL: EKSTERN organisasjon - du (plattformeieren) blir IKKE medlem og er IKKE suveren der. Tenanten skal ALDRI stå i JARVIS_OWNER_EXTRA_TENANTS (HF3 §16.2/PC-2).");
    }
  }
}

function printReport(io: ProvisionCliIo, report: BusinessTenantProvisioningReport): void {
  io.out("");
  io.out(report.idempotent_replay ? "Tenanten fantes allerede - ingenting ble endret (idempotent)." : "Bedrifts-tenant klar:");
  io.out(`  tenant_id:  ${report.tenant_id}`);
  io.out(`  navn:       ${report.name}`);
  io.out(`  opprettet:  tenant=${report.created.tenant} spaces=[${report.created.memory_spaces.join(",")}] medlemskap=${report.created.membership}`);
  io.out(`  fantes fra før: tenant=${report.already_present.tenant} spaces=[${report.already_present.memory_spaces.join(",")}] medlemskap=${report.already_present.membership}`);
  if (report.org !== undefined) {
    io.out(`  organisasjon: profil=${report.org.profile_created ? "opprettet" : "fantes fra før"} relasjon=${RELATION_LABEL[report.org.relation]} eier=${report.org.owner_person_id} livssyklus=${report.org.lifecycle_state}`);
  }
  io.out(`  sveipene finner tenanten (jarvis_list_business_tenant_ids): ${report.visible_to_business_sweeps === null ? "kunne ikke kontrolleres" : report.visible_to_business_sweeps}`);
  io.out(`  RLS-bevis: ${report.rls_probe.enforced === true ? "bestått (fremmed kontekst ser 0 rader)" : "ikke vurdert - denne rollen omgår RLS (admin); isolasjonen er bevist av testene, ikke av denne kjøringen"}`);
  io.out("");
  io.out("Dette må DU gjøre etterpå (ingenting av det skjer automatisk):");
  report.owner_actions.forEach((line, i) => io.out(`  ${i + 1}. ${line}`));
  io.out("");
}

/** Feilkoder som er bruksfeil (exit 2); resten er konflikt/avvist av databasen (exit 3). */
const USAGE_CODES = new Set(["name_invalid", "slug_invalid", "owner_invalid", "tenant_owner_invalid", "legal_identity_invalid", "mc_input_requires_flag"]);

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input, 3 = konflikt/avvist av databasen. */
export async function runProvisionBusinessTenantCli(
  argv: readonly string[],
  owner: ProvisionBusinessTenantOwner,
  pool: pg.Pool,
  io: ProvisionCliIo,
  options: ProvisionCliOptions = {}
): Promise<number> {
  const mc = options.membershipV2 === true;
  let args: ProvisionCliArgs;
  try {
    args = parseProvisionCliArgs(argv, { membershipV2: mc });
  } catch (err) {
    io.err(`${(err as Error).message}`);
    io.err('bruk: provision-business-tenant-main.ts --name "Kundeoppfølging AS" [--slug kundeoppfolging] [--confirm <tenant_id>]');
    if (mc) io.err('       (organisasjonsmodellen er på:) [--tenant-owner <person_id> [--tenant-owner-name "Navn"]] [--legal-name "Juridisk navn"] [--registration-id <nr> --jurisdiction <XX>]');
    return 2;
  }
  if (args.name === undefined) {
    io.err("--name er påkrevd (eieren velger navnet selv - ingenting utledes fra konfig)");
    return 2;
  }
  const input: ProvisionBusinessTenantInput = { name: args.name, ...(args.slug !== undefined ? { slug: args.slug } : {}), ...(mc ? mcInput(args, owner) : {}) };
  let plan: BusinessTenantPlan;
  try {
    plan = previewBusinessTenant(input, owner.owner_person_id);
  } catch (err) {
    if (err instanceof BusinessTenantProvisioningError) {
      io.err(`ugyldig input: ${err.message}`);
      return 2;
    }
    throw err;
  }
  printPlan(io, plan);
  if (args.confirm === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å opprette tenanten, kjør samme kommando med  --confirm ${plan.tenant_id}`);
    return 0;
  }
  if (args.confirm !== plan.tenant_id) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en fra planen (${plan.tenant_id}) - ingenting er skrevet`);
    return 2;
  }
  try {
    const report = await provisionBusinessTenant(pool, owner, input, { via: "cli", ...(mc ? { membershipV2: true, ownerTenants: options.ownerTenants } : {}) });
    printReport(io, report);
    return 0;
  } catch (err) {
    if (err instanceof BusinessTenantProvisioningError) {
      io.err(`avvist: ${err.message} - ingenting er endret`);
      return USAGE_CODES.has(err.code) ? 2 : 3;
    }
    if (err instanceof ExternalTenantInOwnerTenantsError) {
      io.err(`avvist: ${err.message} - ingenting er endret`);
      return 3;
    }
    throw err;
  }
}
