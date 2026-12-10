// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  COMPANY_LOCK_DEFAULT_THRESHOLDS, DEFAULT_ORG_LOCK_POLICY, MC_COMPANY_LOCK_ENV, SECURITY_TIERS, isValidTenantIdInput
} from "@jarvis/contracts";
import type { CompanyLockAdminService } from "@jarvis/core";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K3): EIER-CLI for Company Lock på NAS: sett en organisasjons tier og publiser en lock-policy. Samme autoritet som `authority-policy` (D-131): eierens egen maskin med ADMIN-databasetilgang (`migrate`-tjenesten); aldri en nettverksrute (runtime-rollen har kun SELECT på
 * `org_lock_policies`, og `organizations.security_tier` er en eier-handling).
 *
 * Kommandoer (første argument; skrivende er en DRY-RUN uten `--confirm <tenant-id>`):
 *   status --tenant T                          les: tier (rå og effektiv), gjeldende policy (innhold i klartekst), og hver versjons kontrollsum og lesbarhet
 *   list-invalid-tiers                         les (alle tenanter): organisasjoner med en tier-verdi UTENFOR vokabularet; hver av dem blokkerer ALLE oppdateringer av organisasjonsraden til `set-tier` har rettet verdien (A-L3)
 *   template                                   skriver standardpolicyen som JSON (utgangspunkt for en egen policy; en policy kan KUN stramme)
 *   set-tier --tenant T --tier standard|elevated|high|none
 *   publish --tenant T (--file F | --stdin) --reason TEKST
 *
 * Modusen (JARVIS_MC_COMPANY_LOCK) settes KUN i api og worker, aldri i `migrate` der denne CLI-en kjører: den leses ikke her og sies ærlig å være ukjent. Tier og policy kan forberedes mens flagget er AV; de får virkning først i `observe` (revisjon) og `enforce`.
 * UTSKRIFT (I-7): HVER linje (unntatt `template`: JSON til en pipe) går gjennom `terminalSafe`.
 */
export interface CompanyLockCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CompanyLockCliContext {
  admin: Pick<CompanyLockAdminService, "setTier" | "publishPolicy" | "status" | "listInvalidTiers">;
  io: CompanyLockCliIo;
  readStdin(): Promise<string>;
  readFile(path: string): string;
  /** `person:<id>` for eieren som kjører kommandoen (revisjon); ellers `system:operator_cli`. */
  actor_ref?: string | undefined;
}

export class CompanyLockCliUsageError extends Error {}

interface Spec {
  readonly flags: readonly string[];
  readonly required: readonly string[];
  readonly write: boolean;
  readonly switches?: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: ["tenant"], write: false },
  "list-invalid-tiers": { flags: [], required: [], write: false },
  template: { flags: [], required: [], write: false },
  "set-tier": { flags: ["tenant", "tier", "confirm"], required: ["tenant", "tier"], write: true },
  publish: { flags: ["tenant", "file", "reason", "confirm"], required: ["tenant", "reason"], write: true, switches: ["stdin"] }
};

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const POLICY_MAX_BYTES = 16_384;

export interface CompanyLockCliArgs {
  command: string;
  flags: Record<string, string>;
  stdin: boolean;
}

export function parseCompanyLockArgs(argv: readonly string[]): CompanyLockCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new CompanyLockCliUsageError(`kommando mangler (${Object.keys(SPECS).join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new CompanyLockCliUsageError(`ukjent kommando «${command.slice(0, 40)}» (${Object.keys(SPECS).join(", ")})`);
  const flags: Record<string, string> = {};
  let stdin = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new CompanyLockCliUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (spec.switches?.includes(key) === true) {
      if (stdin) throw new CompanyLockCliUsageError(`--${key} er oppgitt flere ganger`);
      stdin = true;
      continue;
    }
    if (!spec.flags.includes(key)) throw new CompanyLockCliUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new CompanyLockCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new CompanyLockCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) if (flags[key] === undefined) throw new CompanyLockCliUsageError(`--${key} er påkrevd for ${command}`);
  if (flags["tenant"] !== undefined && !TENANT_PATTERN.test(flags["tenant"])) throw new CompanyLockCliUsageError("--tenant må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  if (flags["tier"] !== undefined && flags["tier"] !== "none" && !(SECURITY_TIERS as readonly string[]).includes(flags["tier"])) throw new CompanyLockCliUsageError(`--tier må være ${[...SECURITY_TIERS, "none"].join(", ")}`);
  if (command === "publish" && stdin === (flags["file"] !== undefined)) throw new CompanyLockCliUsageError("oppgi NØYAKTIG én av --file <sti> og --stdin");
  if (flags["reason"] !== undefined && (flags["reason"].trim().length === 0 || flags["reason"].length > 500)) throw new CompanyLockCliUsageError("--reason må være 1-500 tegn");
  return { command, flags, stdin };
}

const USAGE = `bruk: company-lock-main.ts <${Object.keys(SPECS).join("|")}> ... (dry-run uten --confirm; se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)`;

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runCompanyLockCli(argv: readonly string[], ctx: CompanyLockCliContext): Promise<number> {
  const io: CompanyLockCliIo = { out: (line) => ctx.io.out(terminalSafe(line)), err: (line) => ctx.io.err(terminalSafe(line)) };
  let args: CompanyLockCliArgs;
  try {
    args = parseCompanyLockArgs(argv);
  } catch (err) {
    if (!(err instanceof CompanyLockCliUsageError)) throw err;
    io.err(err.message);
    io.err(USAGE);
    return 2;
  }
  const { command, flags } = args;
  if (command === "template") {
    // JSON til en pipe: ikke gjennom `terminalSafe` (det er maskinlesbart og inneholder kun faste tall og nøkler).
    ctx.io.out(JSON.stringify(DEFAULT_ORG_LOCK_POLICY, null, 2));
    return 0;
  }
  if (command === "list-invalid-tiers") {
    const invalid = await ctx.admin.listInvalidTiers();
    io.out(`${invalid.length} organisasjon(er) har en tier-verdi utenfor vokabularet (${SECURITY_TIERS.join(", ")}).`);
    for (const row of invalid) io.out(`  ${row.tenant_id}: tier «${row.tier_raw}»`);
    if (invalid.length > 0) {
      io.out("ADVARSEL: tier-vokabularets CHECK-kontroll er da NOT VALID, og HVER oppdatering av en slik organisasjonsrad (livssyklus, navn, eier) avvises av databasen til verdien er rettet. I drift behandles en ukjent tier som high (aldri slakkere).");
      io.out("Rett hver med: set-tier --tenant T --tier standard|elevated|high|none --confirm T (ingenting endres automatisk).");
    }
    return 0;
  }
  const tenant = flags["tenant"] as string;
  if (!isValidTenantIdInput(tenant)) {
    io.err("ugyldig tenant-id");
    return 2;
  }
  if (command === "status") {
    const status = await ctx.admin.status(tenant);
    if (status === null) {
      io.err("AVVIST: tenanten finnes ikke");
      return 3;
    }
    io.out(`MERK: modusen (${MC_COMPANY_LOCK_ENV}) settes kun i api og worker og er ukjent her; tier og policy får virkning først i observe/enforce.`);
    io.out(`Tier: ${status.tier_raw ?? "ingen"} (effektiv: ${status.tier_effective}${status.unknown_tier ? ", UKJENT verdi: behandles som high" : ""}); organisasjonsprofil: ${status.has_organization_profile ? "ja" : "nei"}`);
    io.out(`Policyversjoner: ${status.versions.length === 0 ? "ingen (kode-standarden gjelder)" : status.versions.map((v) => `v${v.version}${v.readable ? "" : " ULESELIG"} (${v.policy_digest.slice(0, 12)}, ${v.created_by})`).join(", ")}`);
    if (status.versions.some((v) => !v.readable)) io.out("ADVARSEL: en uleselig versjon hoppes over i drift: den siste LESBARE versjonen gjelder (kode-standarden kun hvis ingen av de nyeste er lesbare), og et signal sendes; publiser en ny versjon for å erstatte den.");
    io.out(status.policy === null ? "Gjeldende policy: kode-standarden" : `Gjeldende policy (v${status.policy_version ?? "?"}): ${JSON.stringify(status.policy)}`);
    io.out(`Kode-standarden (elevated): ${JSON.stringify(COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated)}`);
    return 0;
  }
  if (flags["confirm"] === undefined) {
    io.out(`DRY-RUN: ${command} for ${tenant} ville bli utført. Kjør på nytt med --confirm ${tenant} for å utføre.`);
    return 0;
  }
  if (flags["confirm"] !== tenant) {
    io.err("--confirm må være NØYAKTIG tenant-id-en");
    return 2;
  }
  const by = ctx.actor_ref;
  if (command === "set-tier") {
    const tier = flags["tier"] === "none" ? null : flags["tier"];
    const out = await ctx.admin.setTier({ tenant_id: tenant, tier, ...(by !== undefined ? { by } : {}) });
    if (!out.ok) {
      io.err(`AVVIST: ${out.code}`);
      return 3;
    }
    io.out(out.changed ? `Tier satt: ${out.from ?? "ingen"} -> ${out.to ?? "ingen"}. Revisjon: company_lock.tier_set.` : `Tieren er allerede ${out.to ?? "ingen"} (ingen endring).`);
    return 0;
  }
  // publish
  let text: string;
  try {
    text = args.stdin ? await ctx.readStdin() : ctx.readFile(flags["file"] as string);
  } catch {
    io.err("AVVIST: kunne ikke lese policyen");
    return 3;
  }
  if (Buffer.byteLength(text, "utf8") > POLICY_MAX_BYTES) {
    io.err("AVVIST: policyen er for stor");
    return 3;
  }
  let policy: unknown;
  try {
    policy = JSON.parse(text);
  } catch {
    io.err("AVVIST: ugyldig JSON");
    return 3;
  }
  const out = await ctx.admin.publishPolicy({ tenant_id: tenant, policy, reason: flags["reason"], ...(by !== undefined ? { by } : {}) });
  if (!out.ok) {
    io.err(`AVVIST: ${out.code}`);
    return 3;
  }
  io.out(`Utført: versjon ${out.version}${out.supersedes !== null ? ` (etter v${out.supersedes})` : ""}, kontrollsum ${out.policy_digest}. Gjelder fra neste forespørsel. Revisjon: company_lock.policy_published.`);
  return 0;
}
