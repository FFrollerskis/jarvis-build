// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { SANITIZED_EXPORT_SCHEMA, SECRET_REF_ACTOR_RE, VAULT_ENVIRONMENTS, isVaultEnvironment, type ExportRefusalCode, type VaultSignalSink } from "@jarvis/contracts";
import {
  EXPORT_ALLOWLIST, EXPORT_ALLOWLIST_VERSION, EXPORT_MAX_BYTES, ExportRefusal, allowlistDigest, assertExportEnvironments, assertImportEnvironment, auditExportRefusal, auditExportRun, buildSanitizedExport,
  describeAllowlist, loadSanitizedExport, redactForLog, validateSanitizedExport, type ExportSummary, type SanitizedExport
} from "@jarvis/core";
import { jsonTerminalSafe } from "./vault-refs-cli.ts";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC5b (HF3 MC-5 del b, K7, VT6): EIER-CLI for det SANITERTE EKSPORT-GATET - den ENESTE veien en tenants data forlater produksjon mot staging. Skilt fra prosess-inngangen (`sanitized-export-main.ts`) så den kan testes uten å starte en prosess. Samme autoritet som `org-admin`/
 * `device-trust`/`vault-refs` (D-131): en EKSPLISITT eier-handling på eierens egen maskin med ADMIN-databasetilgang (`migrate`-tjenesten), ingen rute, ingenting kjører automatisk. Biblioteket (`@jarvis/core`, `vault-v2/export`) eier alle reglene; dette er det tynne skallet.
 *
 * Kommandoer (første argument):
 *   allowlist                                                          les: den LUKKEDE allowlisten (tabeller, kolonner og hvordan hver behandles) og avtrykket (ingen database)
 *   export  --tenant <id> --target-environment staging [--confirm <tenant>]
 *                                                                      leser tenanten fra PROD (kun når prosessen kjører i prod; READ ONLY), pseudonymiserer med et saltet HMAC som forkastes, fjerner fritekst, skanner hele utdata, og gir en eksportfil på `artifact`-kanalen (stdout)
 *   import  [--confirm <export_id>]                                    leser en eksportfil fra stdin og skriver den inn i STAGING (kun når prosessen kjører i staging; én transaksjon; aldri overskriving)
 *
 * Sikkerhet: begge skrivende kommandoer er en DRY-RUN uten `--confirm` (export: hele rørledningen kjøres i minnet - ingen fil, ingen revisjon; import: innlastingen kjøres og RULLES TILBAKE). `--confirm` må være NØYAKTIG tenant-id-en (export) eller eksport-id-en (import): typet bekreftelse.
 * Miljøvakten avviser FØR noe leses eller skrives: eksport kun fra `prod` til `staging`, innlasting kun i `staging`; et avslag reviderer `vault.export_refused` (best effort) og gir signal. `vault.export_run` skrives FØR filen frigis (en feil der = ingen fil). Saltet lages per kjøring (32 byte), tas aldri fra argumenter eller
 * miljø, og nullstilles etterpå. All utskrift (unntatt selve filen) går gjennom `terminalSafe`; oppsummering og feil går til `out`/`err` (stderr i prosessen), filen til `artifact` (stdout).
 */
export interface SanitizedExportCliIo {
  out(line: string): void;
  err(line: string): void;
  /** Selve eksportfilen (kompakt JSON + linjeskift): kun ved en bekreftet eksport. Maskinlesbar; går ikke gjennom `terminalSafe` (men `jsonTerminalSafe`). */
  artifact(text: string): void;
}

export interface SanitizedExportCliContext {
  owner: { owner_person_id: string };
  /** ADMIN-pool (kun `migrate`): eksport leser READ ONLY, innlasting skriver i én transaksjon. */
  pool: pg.Pool;
  /** Prosessens miljø (`JARVIS_ENV`): avgjør om eksport (prod) eller innlasting (staging) i det hele tatt er lov. */
  env: Readonly<Record<string, string | undefined>>;
  io: SanitizedExportCliIo;
  /** Leser eksportfilen (stdin) til import. */
  readInput?: () => Promise<string>;
  now?: () => Date;
  /** KUN tester: gir et fast salt. I drift er det alltid `randomBytes(32)`; det finnes ingen flagg eller miljøvariabel for salt. */
  newSalt?: () => Uint8Array;
  newExportId?: () => string;
  signals?: VaultSignalSink;
}

export class SanitizedExportCliUsageError extends Error {}

function guardedIo(io: SanitizedExportCliIo): SanitizedExportCliIo {
  return { out: (line) => io.out(terminalSafe(line)), err: (line) => io.err(terminalSafe(line)), artifact: (text) => io.artifact(text) };
}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  allowlist: { flags: [], required: [] },
  export: { flags: ["tenant", "target-environment", "confirm"], required: ["tenant", "target-environment"] },
  import: { flags: ["confirm"], required: [] }
};

export const SANITIZED_EXPORT_COMMANDS: readonly string[] = Object.freeze(Object.keys(SPECS));

export interface SanitizedExportCliArgs {
  command: string;
  flags: Record<string, string>;
}

export function parseSanitizedExportCliArgs(argv: readonly string[]): SanitizedExportCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new SanitizedExportCliUsageError(`kommando mangler (${SANITIZED_EXPORT_COMMANDS.join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new SanitizedExportCliUsageError(`ukjent kommando «${command.slice(0, 40)}» (${SANITIZED_EXPORT_COMMANDS.join(", ")})`);
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new SanitizedExportCliUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (!spec.flags.includes(key)) throw new SanitizedExportCliUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${spec.flags.length === 0 ? "ingen" : spec.flags.map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new SanitizedExportCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new SanitizedExportCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new SanitizedExportCliUsageError(`--${key} er påkrevd for ${command}`);
  }
  if (flags["tenant"] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(flags["tenant"])) throw new SanitizedExportCliUsageError("--tenant må være en tenant-id (bokstaver, siffer, _ . : -; 1-128 tegn)");
  // målet MÅ være et kjent miljønavn (en skrivefeil er en bruksfeil); om det er det LOVLIGE målet (staging) avgjør miljøvakten, med revisjon
  if (flags["target-environment"] !== undefined && !isVaultEnvironment(flags["target-environment"])) throw new SanitizedExportCliUsageError(`--target-environment må være ${VAULT_ENVIRONMENTS.join(", ")} (kun staging er lov)`);
  if (flags["confirm"] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(flags["confirm"])) throw new SanitizedExportCliUsageError("--confirm må være nøyaktig id-en kommandoen oppgir");
  return { command, flags };
}

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runSanitizedExportCli(argv: readonly string[], rawCtx: SanitizedExportCliContext): Promise<number> {
  const ctx: SanitizedExportCliContext = { ...rawCtx, io: guardedIo(rawCtx.io) };
  const { io } = ctx;
  let args: SanitizedExportCliArgs;
  try {
    args = parseSanitizedExportCliArgs(argv);
  } catch (err) {
    if (!(err instanceof SanitizedExportCliUsageError)) throw err;
    io.err(err.message);
    io.err(`bruk: sanitized-export-main.ts <${SANITIZED_EXPORT_COMMANDS.join("|")}> ... (dry-run uten --confirm; se docs/runbooks/WPMC5B_VAULT_V2.md)`);
    return 2;
  }
  if (args.command === "allowlist") return allowlist(ctx);
  const actor = `person:${ctx.owner.owner_person_id}`;
  if (!SECRET_REF_ACTOR_RE.test(actor)) {
    io.err("eier-id-en kan ikke brukes som aktør (tillatte tegn: bokstaver, siffer, _ . : -) - ingenting er endret");
    return 2;
  }
  return args.command === "export" ? exportCommand(ctx, args) : importCommand(ctx, args);
}

function allowlist(ctx: SanitizedExportCliContext): number {
  const { io } = ctx;
  io.out("");
  io.out(`Sanitert eksport: allowlist ${EXPORT_ALLOWLIST_VERSION} (avtrykk ${allowlistDigest()})`);
  io.out("Kun disse tabellene og kolonnene kan eksporteres; alt annet avvises. En ny tabell er ikke eksporterbar før den er klassifisert i modules/core/src/vault-v2/export/allowlist.ts.");
  for (const line of describeAllowlist(EXPORT_ALLOWLIST)) io.out(line);
  io.out("Fritekst eksporteres aldri (fjernes). Direkte identifikatorer får et saltet, forkastet HMAC-pseudonym per eksport. Kun business-tenants kan eksporteres. Kilde: prod (READ ONLY). Mål: staging.");
  io.out("");
  return 0;
}

const detailText = (r: ExportRefusal): string => (r.detail.length > 0 ? ` (${r.detail.slice(0, 8).join(", ")})` : "");
const REFUSAL_TEXT: Readonly<Partial<Record<ExportRefusalCode, string>>> = {
  source_environment_not_prod: "eksport leser kun fra prod; denne prosessen kjører ikke i prod (JARVIS_ENV)",
  target_environment_invalid: "eksport skriver kun til staging (aldri dev, prod eller recovery)",
  import_environment_not_staging: "innlasting kjører kun i staging; denne prosessen kjører ikke i staging (JARVIS_ENV)",
  tenant_not_found: "tenanten finnes ikke", tenant_not_exportable: "kun business-tenants kan eksporteres (en personlig tenant eksporteres aldri)",
  closed_value_violation: "en verdi er utenfor kolonnens lukkede form (utvid allowlisten bevisst, aldri stille)", secret_detected: "skanneren fant en hemmelighet i utdata", pii_detected: "PII-detektorene fant en ikke-syntetisk identifikator i utdata",
  pseudonym_collision: "to ulike verdier fikk samme pseudonym; kjør eksporten på nytt (nytt salt)", artifact_invalid: "eksportfilen er ugyldig (skjema, nøkler eller kontrollsum)", artifact_environment_mismatch: "eksportfilen er ikke prod -> staging",
  allowlist_stale: "eksportfilen er laget under en annen allowlist (versjon eller avtrykk); eksporter på nytt", row_limit_exceeded: "taket på antall rader eller størrelse er nådd (aldri en stille avkorting)",
  target_conflict: "staging har allerede disse radene (innlastingen overskriver aldri); ingenting er skrevet", table_not_allowlisted: "filen har en tabell utenfor allowlisten", column_not_allowlisted: "filen har en kolonne utenfor allowlisten", io_error: "en feil under kjøringen"
};

/** Skriver avslaget (kun kode, tekst og kolonnenavn fra allowlisten), reviderer det best effort og gir exit 3. */
async function refuse(ctx: SanitizedExportCliContext, refusal: ExportRefusal, context: { phase: "export" | "import"; tenant: string | null; target: string | null }): Promise<number> {
  const { io } = ctx;
  io.err(`avvist: ${refusal.code}${detailText(refusal)}: ${REFUSAL_TEXT[refusal.code] ?? "avvist"} - ingenting er skrevet`);
  if (context.tenant !== null) {
    const written = await auditExportRefusal(
      ctx.pool, context.tenant, ctx.owner.owner_person_id, refusal,
      { phase: context.phase, source_environment: ctx.env["JARVIS_ENV"] !== undefined && isVaultEnvironment(ctx.env["JARVIS_ENV"]) ? ctx.env["JARVIS_ENV"] : null, target_environment: context.target },
      ctx.signals, (ctx.now ?? (() => new Date()))().getTime()
    );
    io.err(written ? "  avslaget er revidert (vault.export_refused)" : "  avslaget kunne ikke revideres i denne databasen (best effort)");
  }
  return 3;
}

function unexpected(io: SanitizedExportCliIo, err: unknown): number {
  // En databasefeil kan bære verdier: skann FØRST, kutt etterpå (aldri `message.slice`).
  io.err(`avvist: ${redactForLog(err instanceof Error ? err.message : String(err), 300)} - ingenting er skrevet`);
  return 3;
}

function printSummary(io: SanitizedExportCliIo, summary: ExportSummary): void {
  io.out(`  eksport-id ${summary.export_id}`);
  for (const [table, count] of Object.entries(summary.tables)) io.out(`  ${table}: ${count} rader`);
  io.out(`  sum ${summary.total_rows} rader, ${summary.bytes} byte, kontrollsum ${summary.checksum}`);
  io.out("  skanner (hemmeligheter og PII): 0 funn; fritekst er fjernet; direkte identifikatorer er pseudonymisert (saltet HMAC, forkastet etter kjøringen)");
}

async function exportCommand(ctx: SanitizedExportCliContext, args: SanitizedExportCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const target = args.flags["target-environment"] as string;
  const confirm = args.flags["confirm"];
  const now = (ctx.now ?? (() => new Date()))();
  const phase = { phase: "export" as const, tenant, target };
  io.out("");
  io.out(`Sanitert eksport (ingenting er skrevet ennå): ${tenant}, prod -> ${target}`);
  try {
    assertExportEnvironments(ctx.env["JARVIS_ENV"], target);
  } catch (err) {
    if (err instanceof ExportRefusal) return refuse(ctx, err, phase);
    return unexpected(io, err);
  }
  const salt = ctx.newSalt?.() ?? randomBytes(32);
  let built: { artifact: SanitizedExport; summary: ExportSummary };
  try {
    built = await buildSanitizedExport(ctx.pool, {
      tenant_id: tenant, process_environment: ctx.env["JARVIS_ENV"], target_environment: target, salt, export_id: ctx.newExportId?.() ?? `exp_${randomBytes(16).toString("hex")}`, now
    });
  } catch (err) {
    return err instanceof ExportRefusal ? refuse(ctx, err, phase) : unexpected(io, err);
  } finally {
    salt.fill(0); // saltet forkastes: ingenting kan lenger koble et pseudonym til en verdi
  }
  printSummary(io, built.summary);
  if (confirm === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet (ingen fil, ingen revisjon). For å utføre, kjør samme kommando med  --confirm ${tenant}  og legg filen i en fil (ops/nas/sanitized-export.sh ... --out <fil>).`);
    return 0;
  }
  if (confirm !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant}) - ingenting er skrevet`);
    return 2;
  }
  try {
    // revisjonen skrives FØR filen frigis: lykkes den ikke, finnes ingen fil
    await auditExportRun(ctx.pool, tenant, ctx.owner.owner_person_id, built.summary, { source: "prod", target });
  } catch (err) {
    const code = await refuse(ctx, new ExportRefusal("io_error"), phase);
    io.err(`  revisjonen kunne ikke skrives (${redactForLog(err instanceof Error ? err.message : String(err), 120)}): filen er IKKE frigitt`);
    return code;
  }
  ctx.io.artifact(`${jsonTerminalSafe(JSON.stringify(built.artifact))}\n`);
  io.out("");
  io.out(`Utført: ${SANITIZED_EXPORT_SCHEMA} ${built.summary.export_id} er skrevet til filkanalen (revisjon vault.export_run er skrevet).`);
  io.out("  Filen inneholder INGEN ekte verdier, men er ikke et sikkerhetsobjekt: legg den kun i staging via `import` (ops/nas/sanitized-export.sh import --in <fil>).");
  return 0;
}

async function importCommand(ctx: SanitizedExportCliContext, args: SanitizedExportCliArgs): Promise<number> {
  const { io } = ctx;
  const confirm = args.flags["confirm"];
  io.out("");
  io.out("Innlasting av sanitert eksport i staging (ingenting er skrevet ennå)");
  try {
    assertImportEnvironment(ctx.env["JARVIS_ENV"]);
  } catch (err) {
    // filen er ikke lest, og denne databasen har ingen tenant å knytte et avslag til: kun melding og exit-kode
    return err instanceof ExportRefusal ? refuse(ctx, err, { phase: "import", tenant: null, target: null }) : unexpected(io, err);
  }
  if (ctx.readInput === undefined) {
    io.err("ingen inndata-kilde (stdin) er koblet til denne kjøringen - ingenting er skrevet");
    return 2;
  }
  let text: string;
  try {
    text = await ctx.readInput();
  } catch (err) {
    return unexpected(io, err);
  }
  let artifact: SanitizedExport | null = null;
  let refusal: ExportRefusal | null = null;
  if (Buffer.byteLength(text, "utf8") > EXPORT_MAX_BYTES) refusal = new ExportRefusal("row_limit_exceeded", ["bytes"]);
  else {
    try {
      artifact = validateSanitizedExport(JSON.parse(text) as unknown);
    } catch (err) {
      refusal = err instanceof ExportRefusal ? err : new ExportRefusal("artifact_invalid", ["json"]);
    }
  }
  if (artifact === null) return refuse(ctx, refusal as ExportRefusal, { phase: "import", tenant: null, target: "staging" });
  const tenantId = (artifact.tables["tenants"]?.rows[0] as Record<string, unknown>)["tenant_id"] as string;
  const phase = { phase: "import" as const, tenant: tenantId, target: "staging" };
  const dry = confirm === undefined;
  if (!dry && confirm !== artifact.export_id) {
    io.err(`--confirm må være NØYAKTIG eksport-id-en (${artifact.export_id}) - ingenting er skrevet`);
    return 2;
  }
  let result: Awaited<ReturnType<typeof loadSanitizedExport>>;
  try {
    result = await loadSanitizedExport(ctx.pool, artifact, { process_environment: ctx.env["JARVIS_ENV"], dry_run: dry, actor: ctx.owner.owner_person_id });
  } catch (err) {
    return err instanceof ExportRefusal ? refuse(ctx, err, phase) : unexpected(io, err);
  }
  io.out(`  eksport-id ${result.export_id} (${artifact.created_at}), tenant ${result.tenant_id}`);
  for (const [table, count] of Object.entries(result.tables)) io.out(`  ${table}: ${count} rader`);
  io.out(`  sum ${result.total_rows} rader; fil og skjema er validert (allowlist ${artifact.allowlist_version}, kontrollsum ${artifact.checksum})`);
  if (dry) {
    io.out("");
    io.out(`DRY-RUN: innlastingen er kjørt og RULLET TILBAKE; staging er uendret. For å utføre, kjør samme kommando med  --confirm ${artifact.export_id}`);
    return 0;
  }
  io.out("");
  io.out("Utført: radene er skrevet i én transaksjon (revisjon vault.export_run, fase import).");
  return 0;
}
