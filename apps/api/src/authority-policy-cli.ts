// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { AUTHORITY_POLICY_MAX_BYTES, MC_AUTHORITY_V2_ENV, authorityPolicyDigest, parseAuthorityPolicy, type AuthorityPolicy } from "@jarvis/contracts";
import { AuthorityPolicyService, type AuthorityPolicyStatus } from "@jarvis/core";

/**
 * WP-MC7 (HF3 MC-7, D-497): EIER-CLI for authority-policyer på NAS, skilt fra prosess-inngangen (`authority-policy-main.ts`) slik at den kan testes uten å starte en prosess. Samme autoritet som `org-admin`/`device-trust` (D-131): en EKSPLISITT eier-handling på
 * eierens egen maskin med ADMIN-databasetilgang - ikke en nettverksrute (authority v2 har ingen rute som kan publisere en policy, og runtime-rollen kan kun seede versjon 1: databasevakten i migrasjon 165).
 *
 * Kommandoer (første argument):
 *   status    --tenant <id>                                                         les: tenantens relasjon, gjeldende policy (versjon, kontrollsum, innhold i klartekst) og historikk (skriver aldri)
 *   verify    --tenant <id>                                                         les: hver versjons format og kontrollsum (en uleselig rad = fail closed i drift)
 *   template  --kind owner|external                                                  skriver standardpolicyen som JSON (ingen database): utgangspunkt for en egen policy
 *   seed      --tenant <id> --kind owner|external --reason <tekst> [--confirm <tenant_id>]     versjon 1 (kun når tenanten ingen policy har)
 *   publish   --tenant <id> (--file <sti> | --stdin) --reason <tekst> [--confirm <tenant_id>]  neste versjon (forrige + 1) fra en JSON-fil/stdin; policyen valideres strengt FØR noe skrives
 *
 * Sikkerhet: skrivende kommandoer er en DRY-RUN uten `--confirm`; `--confirm` må være NØYAKTIG tenant-id-en. Ukjente flagg og duplikater avvises. Policyen valideres av `parseAuthorityPolicy` (lukket, strengt format; en kun-lese-rolle kan aldri stå i en
 * autoritetsliste), og databasen kontrollerer versjonen (monoton, hullfri) og rolleordforrådet på nytt. Historikken kan aldri endres eller slettes (append-only). Begrunnelsen skannes for hemmeligheter før lagring og skrives aldri ut igjen her.
 * Med JARVIS_MC_AUTHORITY_V2 AV lagres policyen, men håndheves ikke (kommandoen sier det); en ny versjon gjør utestående godkjenninger v2 under den forrige ugyldige (policy_version_mismatch).
 */
export interface AuthorityPolicyIo {
  out(line: string): void;
  err(line: string): void;
}

export interface AuthorityPolicyContext {
  /** Den konfigurerte eieren (aktøren i revisjon og `created_by`). */
  owner: { owner_person_id: string; owner_tenant_id: string };
  /** ADMIN-pool (omgår RLS; kun admin kan publisere versjon 2 og senere). */
  pool: pg.Pool;
  io: AuthorityPolicyIo;
  /** Er JARVIS_MC_AUTHORITY_V2 PÅ (observe/enforce)? Kun informasjon i utskriften. */
  authorityV2Mode: "off" | "observe" | "enforce";
  /** Leser en policyfil (høyst `AUTHORITY_POLICY_MAX_BYTES` byte). */
  readFile(path: string): string;
  /** Leser policyen fra stdin (høyst `AUTHORITY_POLICY_MAX_BYTES` byte). */
  readStdin(): Promise<string>;
}

export class AuthorityPolicyUsageError extends Error {}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
  /** Flagg uten verdi. */
  switches?: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: ["tenant"] },
  verify: { flags: ["tenant"], required: ["tenant"] },
  template: { flags: ["kind"], required: ["kind"] },
  seed: { flags: ["tenant", "kind", "reason", "confirm"], required: ["tenant", "kind", "reason"] },
  publish: { flags: ["tenant", "file", "reason", "confirm"], required: ["tenant", "reason"], switches: ["stdin"] }
};

export interface AuthorityPolicyArgs {
  command: string;
  flags: Record<string, string>;
  stdin: boolean;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const KINDS = ["owner", "external"] as const;

export function parseAuthorityPolicyArgs(argv: readonly string[]): AuthorityPolicyArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new AuthorityPolicyUsageError(`kommando mangler (${Object.keys(SPECS).join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new AuthorityPolicyUsageError(`ukjent kommando «${command.slice(0, 40)}» (${Object.keys(SPECS).join(", ")})`);
  const flags: Record<string, string> = {};
  let stdin = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new AuthorityPolicyUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (spec.switches?.includes(key) === true) {
      if (stdin) throw new AuthorityPolicyUsageError(`--${key} er oppgitt flere ganger`);
      stdin = true;
      continue;
    }
    if (!spec.flags.includes(key)) throw new AuthorityPolicyUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${[...spec.flags, ...(spec.switches ?? [])].map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new AuthorityPolicyUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new AuthorityPolicyUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new AuthorityPolicyUsageError(`--${key} er påkrevd for ${command}`);
  }
  if (flags["tenant"] !== undefined && !ID_PATTERN.test(flags["tenant"])) throw new AuthorityPolicyUsageError("--tenant må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  if (flags["kind"] !== undefined && !(KINDS as readonly string[]).includes(flags["kind"])) throw new AuthorityPolicyUsageError(`--kind må være ${KINDS.join(" eller ")}`);
  if (command === "publish") {
    if (stdin === (flags["file"] !== undefined)) throw new AuthorityPolicyUsageError("oppgi NØYAKTIG én av --file <sti> og --stdin");
  }
  if (flags["reason"] !== undefined && (flags["reason"].trim().length === 0 || flags["reason"].length > 500)) throw new AuthorityPolicyUsageError("--reason må være 1-500 tegn");
  return { command, flags, stdin };
}

const USAGE = `bruk: authority-policy-main.ts <${Object.keys(SPECS).join("|")}> ... (dry-run uten --confirm; se docs/runbooks/WPMC7_AUTHORITY_V2.md)`;

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runAuthorityPolicyCli(argv: readonly string[], ctx: AuthorityPolicyContext): Promise<number> {
  const { io } = ctx;
  let args: AuthorityPolicyArgs;
  try {
    args = parseAuthorityPolicyArgs(argv);
  } catch (err) {
    if (!(err instanceof AuthorityPolicyUsageError)) throw err;
    io.err(err.message);
    io.err(USAGE);
    return 2;
  }
  switch (args.command) {
    case "status": return status(ctx, args.flags["tenant"] as string);
    case "verify": return verify(ctx, args.flags["tenant"] as string);
    case "template": return template(ctx, args.flags["kind"] as "owner" | "external");
    case "seed": return write(ctx, args, "seed");
    default: return write(ctx, args, "publish");
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Visning (rene funksjoner, testet)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Policyens regler på én linje hver (klartekst for eieren). */
export function describePolicy(policy: AuthorityPolicy): string[] {
  const roles = (list: readonly string[]): string => (list.length === 0 ? "-" : list.join(","));
  return [
    `klasse B: ${policy.classes.B.authority} roller=[${roles(policy.classes.B.roles)}] min_styrke=${policy.classes.B.min_auth_strength}`,
    `klasse C: ${policy.classes.C.authority} roller=[${roles(policy.classes.C.roles)}] min_styrke=${policy.classes.C.min_auth_strength}`,
    `klasse D: ${policy.classes.D.authority} min_styrke=${policy.classes.D.min_auth_strength}`,
    `godkjenning: kontrakt>=${policy.approval.contract_min} godkjennere=[${roles(policy.approval.approver_roles)}] maks_levetid=${policy.approval.max_ttl_ms / 1000}s krever_grense_for_beløp=${policy.approval.require_limit_for_amount} distinkt_enhet_alltid=${policy.approval.distinct_device_always}`,
    ...policy.thresholds.map((t) => `terskel: fra ${t.at_least_minor} ${t.currency} (minste enhet) godkjennere=[${roles(t.approver_roles)}] distinkt_enhet=${t.require_distinct_device}`),
    `kryss-enhet (PC-1): ekstra handlinger=[${policy.cross_entity.extra_actions.map((a) => `${a.tool_id}.${a.action}`).join(",") || "-"}] distinkt_enhet=${policy.cross_entity.require_distinct_device}`
  ];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function flatten(value: Json, path: string, out: Map<string, string>): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const key of Object.keys(value).sort()) flatten((value as { [key: string]: Json })[key] as Json, path === "" ? key : `${path}.${key}`, out);
  } else {
    out.set(path, JSON.stringify(value));
  }
}

/** Endringene fra `before` til `after` som `sti: gammel -> ny` (tom liste = ingen endring). Lister sammenlignes som en helhet. */
export function diffPolicies(before: AuthorityPolicy, after: AuthorityPolicy): string[] {
  const a = new Map<string, string>();
  const b = new Map<string, string>();
  flatten(before as unknown as Json, "", a);
  flatten(after as unknown as Json, "", b);
  const lines: string[] = [];
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    if (a.get(path) !== b.get(path)) lines.push(`${path}: ${a.get(path) ?? "(ingen)"} -> ${b.get(path) ?? "(ingen)"}`);
  }
  return lines;
}

function effectNote(relation: string | null, status: AuthorityPolicyStatus): string {
  if (status.state === "unreadable") return "ULESELIG: kontrollsum eller format stemmer ikke. I drift nektes klasse B/C/D for tenanten (policy_unreadable) til en ny, gyldig versjon er publisert.";
  if (status.state === "ok") return `Gjeldende policy er versjon ${status.record.version}.`;
  if (relation === "external") return "Ingen policy: en EKSTERN organisasjon uten policy får klasse B/C/D nektet (no_policy_external_tenant); seed en policy (seed --kind external).";
  return "Ingen policy: eierens egen tenant følger dagens oppførsel (implisitt versjon 0, standardpolicyen for eier).";
}

const OFF_NOTE = `MERK: ${MC_AUTHORITY_V2_ENV} er AV - policyen lagres, men håndheves ikke før flagget er observe/enforce (docs/runbooks/WPMC7_AUTHORITY_V2.md).`;

async function relationOf(pool: pg.Pool, tenant: string): Promise<{ exists: boolean; relation: string | null }> {
  const tenantRow = await pool.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenant]);
  if (tenantRow.rowCount === 0) return { exists: false, relation: null };
  const org = await pool.query("SELECT ownership_relation FROM organizations WHERE tenant_id = $1", [tenant]);
  return { exists: true, relation: (org.rows[0] as { ownership_relation: string } | undefined)?.ownership_relation ?? null };
}

async function status(ctx: AuthorityPolicyContext, tenant: string): Promise<number> {
  const { io, pool } = ctx;
  const info = await relationOf(pool, tenant);
  if (!info.exists) {
    io.err(`${tenant} finnes ikke`);
    return 3;
  }
  const service = new AuthorityPolicyService(pool);
  const current = await service.current(tenant);
  io.out("");
  io.out(`Authority-policy for ${tenant}:`);
  io.out(`  relasjon:   ${info.relation ?? "ingen organisasjonsprofil"}   håndheving: ${ctx.authorityV2Mode}`);
  io.out(`  ${effectNote(info.relation, current)}`);
  if (current.state === "ok") {
    io.out(`  versjon ${current.record.version}  kontrollsum ${current.record.policy_digest}`);
    for (const line of describePolicy(current.record.policy)) io.out(`    ${line}`);
  }
  const history = await service.history(tenant, 10);
  io.out(`  historikk (${history.length}):`);
  for (const h of history) io.out(`    v${h.version}${h.supersedes !== null ? ` (etter v${h.supersedes})` : ""} ${h.created_at.toISOString()} av ${h.created_by} ${h.readable ? "ok" : "ULESELIG"}`);
  if (ctx.authorityV2Mode === "off") io.out(`  ${OFF_NOTE}`);
  io.out("");
  return 0;
}

async function verify(ctx: AuthorityPolicyContext, tenant: string): Promise<number> {
  const { io, pool } = ctx;
  const info = await relationOf(pool, tenant);
  if (!info.exists) {
    io.err(`${tenant} finnes ikke`);
    return 3;
  }
  const history = await new AuthorityPolicyService(pool).history(tenant, 200);
  const bad = history.filter((h) => !h.readable);
  io.out(`${tenant}: ${history.length} versjon(er), ${bad.length} uleselig(e)${bad.length > 0 ? ` (v${bad.map((h) => h.version).join(", v")})` : ""}`);
  return bad.length === 0 ? 0 : 3;
}

function template(ctx: AuthorityPolicyContext, kind: "owner" | "external"): number {
  ctx.io.out(JSON.stringify(AuthorityPolicyService.defaultPolicyFor(kind), null, 2));
  return 0;
}

async function loadPolicy(ctx: AuthorityPolicyContext, args: AuthorityPolicyArgs): Promise<{ ok: true; policy: AuthorityPolicy } | { ok: false }> {
  let text: string;
  try {
    text = args.stdin ? await ctx.readStdin() : ctx.readFile(args.flags["file"] as string);
  } catch {
    ctx.io.err("kunne ikke lese policyen (finnes filen, og er den en vanlig fil?)");
    return { ok: false };
  }
  if (Buffer.byteLength(text, "utf8") > AUTHORITY_POLICY_MAX_BYTES) {
    ctx.io.err(`policyen er for stor (høyst ${AUTHORITY_POLICY_MAX_BYTES} byte)`);
    return { ok: false };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    ctx.io.err("policyen er ikke gyldig JSON");
    return { ok: false };
  }
  const parsed = parseAuthorityPolicy(parsedJson);
  if (!parsed.ok) {
    ctx.io.err("policyen er ugyldig (lukket, strengt format: policy_format 1, klassene B/C/D, godkjenning, terskler og kryss-enhet; kun roller fra vokabularet og aldri viewer_auditor i en autoritetsliste). Se `template`.");
    return { ok: false };
  }
  return { ok: true, policy: parsed.policy };
}

async function write(ctx: AuthorityPolicyContext, args: AuthorityPolicyArgs, mode: "seed" | "publish"): Promise<number> {
  const { io, pool } = ctx;
  const tenant = args.flags["tenant"] as string;
  const confirm = args.flags["confirm"];
  if (confirm !== undefined && confirm !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant})`);
    return 2;
  }
  const info = await relationOf(pool, tenant);
  if (!info.exists) {
    io.err(`${tenant} finnes ikke`);
    return 3;
  }
  const service = new AuthorityPolicyService(pool);
  const current = await service.current(tenant);
  let policy: AuthorityPolicy;
  if (mode === "seed") {
    const kind = args.flags["kind"] as "owner" | "external";
    if (current.state !== "none") {
      io.err(`${tenant} har allerede en policy (versjon ${current.state === "ok" ? current.record.version : (current.version ?? "ukjent")}): bruk «publish» for en ny versjon`);
      return 3;
    }
    if (kind === "owner" && info.relation === "external") {
      io.err(`${tenant} er en EKSTERN organisasjon: eier-standarden (dagens oppførsel) gjelder aldri der. Bruk --kind external.`);
      return 3;
    }
    policy = AuthorityPolicyService.defaultPolicyFor(kind);
  } else {
    const loaded = await loadPolicy(ctx, args);
    if (!loaded.ok) return 2;
    policy = loaded.policy;
    if (current.state === "unreadable") io.out(`MERK: gjeldende versjon (${current.version ?? "ukjent"}) er uleselig; en ny, gyldig versjon erstatter den i praksis (historikken beholdes).`);
  }
  const next = current.state === "ok" ? current.record.version + 1 : current.state === "unreadable" ? (current.version ?? 0) + 1 : 1;
  io.out("");
  io.out(`${mode === "seed" ? "Seeding" : "Publisering"} for ${tenant} (relasjon: ${info.relation ?? "ingen profil"}): versjon ${next}, kontrollsum ${authorityPolicyDigest(policy)}`);
  for (const line of describePolicy(policy)) io.out(`    ${line}`);
  if (current.state === "ok") {
    const changes = diffPolicies(current.record.policy, policy);
    io.out(changes.length === 0 ? "  ingen endring mot gjeldende policy (en ny versjon ugyldiggjør likevel utestående godkjenninger v2)" : `  endringer mot v${current.record.version}:`);
    for (const line of changes) io.out(`    ${line}`);
  }
  if (ctx.authorityV2Mode === "off") io.out(`  ${OFF_NOTE}`);
  if (confirm === undefined) {
    io.out(`  DRY-RUN: ingenting er skrevet. Kjør igjen med --confirm ${tenant} for å utføre.`);
    io.out("");
    return 0;
  }
  const outcome = await service.publish({ tenant_id: tenant, policy, reason: args.flags["reason"], actor_person_id: ctx.owner.owner_person_id });
  if (!outcome.ok) {
    io.err(`avvist: ${outcome.code}${outcome.code === "version_conflict" ? " (en samtidig publisering vant; kjør status og prøv igjen)" : ""}`);
    return 3;
  }
  io.out(`  Utført: versjon ${outcome.version}${outcome.supersedes !== null ? ` (etter v${outcome.supersedes})` : ""}, kontrollsum ${outcome.policy_digest}. Revisjon: authority.policy_published.`);
  io.out("");
  return 0;
}
