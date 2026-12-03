// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  ORG_LIFECYCLE_FACTS, evaluateOrgLifecycleTransition, isMembershipStatus, isOrgLifecycleState, membershipTransitionAllowed, normalizeOrgReason, orgLifecycleCapabilities, parseMembershipLimits, validateOrgRoleAssignment
} from "@jarvis/contracts";
import { MembershipService, OrgLifecycleService, backfillOrgProfiles, findBusinessTenantsWithoutOrgProfile } from "@jarvis/core";

/**
 * WP-MC2 (HF3 MC-2, D-497): EIER-CLI for organisasjonsmodellen på NAS, skilt fra prosess-inngangen (`org-admin-main.ts`) slik at den kan testes uten å starte en prosess. Samme autoritet som `provision-business-tenant` og `enroll-ticket` (D-131):
 * en EKSPLISITT eier-handling på eierens egen maskin med ADMIN-databasetilgang - ikke en nettverksrute (MC-2 har ingen rute for livssyklus/medlemskap; runtime-rollen har ingen UPDATE-grant på tabellene).
 *
 * Kommandoer (første argument):
 *   status            --tenant <id>                                          les: profil, kapabiliteter, medlemmer, siste livssyklushendelser (skriver aldri)
 *   backfill          [--confirm backfill]                                    kontrollerer/kjører bakfyllingen av organisasjonsprofiler (idempotent; samme SQL som migrasjon 161)
 *   lifecycle         --tenant <id> --to <tilstand> --reason <tekst> [--evidence-ref <id>] [--fact <navn>]... [--confirm <tenant_id>]
 *   member-status     --tenant <id> --person <id> --to <status> --reason <tekst> [--confirm <tenant_id>]
 *   member-roles      --tenant <id> --person <id> --roles <rolle,rolle> [--confirm <tenant_id>]
 *   member-limits     --tenant <id> --person <id> --limit <minor>:<VALUTA>|none [--confirm <tenant_id>]
 *   member-validity   --tenant <id> --person <id> --valid-from <ISO|none> --valid-to <ISO|none> [--confirm <tenant_id>]
 *
 * Sikkerhet: ALLE skrivende kommandoer er en DRY-RUN uten `--confirm` (viser nåtilstand og den rene beslutningen, skriver ingenting). `--confirm` må være NØYAKTIG tenant-id-en (backfill: ordet `backfill`) - typet bekreftelse som i
 * provisjoneringen. Ukjente flagg og duplikater avvises. Ingen hemmeligheter leses, skrives eller skrives ut. Tjenestene er de samme som testene dekker (`OrgLifecycleService`, `MembershipService`); denne filen avgjør kun bruk og utskrift.
 * Med JARVIS_MC_MEMBERSHIP_V2 AV lagres endringene, men håndheves ikke (identitet og skriveport leser dem først med flagget PÅ) - kommandoen sier det.
 */
export interface OrgAdminIo {
  out(line: string): void;
  err(line: string): void;
}

export interface OrgAdminContext {
  /** Den konfigurerte eieren (aktøren i hendelser og audit). */
  owner: { owner_person_id: string; owner_tenant_id: string };
  /** ADMIN-pool (omgår RLS): kommandoene går på tvers av tenants. */
  pool: pg.Pool;
  io: OrgAdminIo;
  /** Er JARVIS_MC_MEMBERSHIP_V2 på? Kun informasjon i utskriften. */
  membershipV2: boolean;
}

export class OrgAdminUsageError extends Error {}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
  multi?: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: ["tenant"] },
  backfill: { flags: ["confirm"], required: [] },
  lifecycle: { flags: ["tenant", "to", "reason", "evidence-ref", "fact", "confirm"], required: ["tenant", "to", "reason"], multi: ["fact"] },
  "member-status": { flags: ["tenant", "person", "to", "reason", "confirm"], required: ["tenant", "person", "to", "reason"] },
  "member-roles": { flags: ["tenant", "person", "roles", "confirm"], required: ["tenant", "person", "roles"] },
  "member-limits": { flags: ["tenant", "person", "limit", "confirm"], required: ["tenant", "person", "limit"] },
  "member-validity": { flags: ["tenant", "person", "valid-from", "valid-to", "confirm"], required: ["tenant", "person", "valid-from", "valid-to"] }
};

export interface OrgAdminArgs {
  command: string;
  flags: Record<string, string>;
  facts: string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
/** Fakta eieren kan attestere. Karensen (`cooling_off_elapsed`) er ALDRI attesterbar: databasen beregner den fra tidspunktet for innmeldingen i `delete_pending`. */
const ATTESTABLE_FACTS: readonly string[] = ORG_LIFECYCLE_FACTS.filter((fact) => fact !== "cooling_off_elapsed");

export function parseOrgAdminArgs(argv: readonly string[]): OrgAdminArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new OrgAdminUsageError(`kommando mangler (${Object.keys(SPECS).join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new OrgAdminUsageError(`ukjent kommando «${command.slice(0, 40)}» (${Object.keys(SPECS).join(", ")})`);
  const flags: Record<string, string> = {};
  const facts: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new OrgAdminUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (!spec.flags.includes(key)) throw new OrgAdminUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${spec.flags.map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new OrgAdminUsageError(`--${key} mangler verdi`);
    if (spec.multi?.includes(key) === true) {
      if (!ATTESTABLE_FACTS.includes(value)) throw new OrgAdminUsageError(`ukjent eller ikke-attesterbart faktum «${value.slice(0, 40)}» (gyldige: ${ATTESTABLE_FACTS.join(", ")}; karensen beregnes av databasen)`);
      if (facts.includes(value)) throw new OrgAdminUsageError(`--${key} ${value} er oppgitt flere ganger`);
      facts.push(value);
    } else {
      if (key in flags) throw new OrgAdminUsageError(`--${key} er oppgitt flere ganger`);
      flags[key] = value;
    }
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new OrgAdminUsageError(`--${key} er påkrevd for ${command}`);
  }
  for (const key of ["tenant", "person"]) {
    if (flags[key] !== undefined && !ID_PATTERN.test(flags[key] as string)) throw new OrgAdminUsageError(`--${key} må være a-z, 0-9, bindestrek og understrek (2-64 tegn)`);
  }
  // Formatfeil er bruksfeil (exit 2, FØR databasen røres). Regelfeil (rekkefølge, aktiverte roller, lovlige overganger ...) avgjøres av tjenestene (exit 3, med audit).
  if (flags["roles"] !== undefined && flags["roles"].split(",").some((role) => role.length === 0)) throw new OrgAdminUsageError("--roles må være en kommaseparert liste uten tomme ledd (f.eks. owner,viewer_auditor)");
  if (flags["limit"] !== undefined && flags["limit"] !== "none" && !LIMIT_PATTERN.test(flags["limit"])) throw new OrgAdminUsageError("--limit må være <beløp i minste enhet>:<VALUTA> (f.eks. 100000:NOK) eller none");
  for (const key of ["valid-from", "valid-to"]) {
    if (flags[key] !== undefined && parseWhen(flags[key] as string) === "invalid") throw new OrgAdminUsageError(`--${key} må være en ISO-dato (2030-01-01 eller 2030-01-01T00:00:00Z) eller none`);
  }
  return { command, flags, facts };
}

const LIMIT_PATTERN = /^\d{1,15}:[A-Z]{3}$/;

/** `none` = ubegrenset (null). Kun ISO-8601 (dato eller dato+tid med tidssone); alt annet er ugyldig - aldri en stille korreksjon. */
function parseWhen(raw: string): Date | null | "invalid" {
  if (raw === "none") return null;
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(raw)) return "invalid";
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d : "invalid";
}

const iso = (d: Date | null): string => (d === null ? "ubegrenset" : d.toISOString());

interface OrgRow {
  org_id: string;
  ownership_relation: string;
  lifecycle_state: string;
  lifecycle_changed_at: Date;
  owner_person_id: string | null;
  legal_name: string | null;
  registration_id: string | null;
  jurisdiction: string | null;
}

async function readOrg(pool: pg.Pool, tenant: string): Promise<OrgRow | undefined> {
  return (await pool.query("SELECT org_id, ownership_relation, lifecycle_state, lifecycle_changed_at, owner_person_id, legal_name, registration_id, jurisdiction FROM organizations WHERE tenant_id = $1", [tenant])).rows[0] as OrgRow | undefined;
}

interface MemberRow {
  person_id: string;
  role: string;
  org_roles: string[];
  status: string;
  valid_from: Date | null;
  valid_to: Date | null;
  limits: Record<string, unknown>;
  membership_epoch: string;
}

async function readMember(pool: pg.Pool, tenant: string, person: string): Promise<MemberRow | undefined> {
  return (await pool.query("SELECT person_id, role, org_roles, status, valid_from, valid_to, limits, membership_epoch::text AS membership_epoch FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [tenant, person])).rows[0] as MemberRow | undefined;
}

const OFF_NOTE = "MERK: JARVIS_MC_MEMBERSHIP_V2 er AV - endringen lagres, men håndheves ikke før flagget er PÅ (docs/runbooks/WPMC2_ORG_SCHEMA.md).";

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runOrgAdminCli(argv: readonly string[], ctx: OrgAdminContext): Promise<number> {
  const { io } = ctx;
  let args: OrgAdminArgs;
  try {
    args = parseOrgAdminArgs(argv);
  } catch (err) {
    if (!(err instanceof OrgAdminUsageError)) throw err;
    io.err(err.message);
    io.err(`bruk: org-admin-main.ts <${Object.keys(SPECS).join("|")}> --tenant <id> ... (dry-run uten --confirm; se docs/runbooks/WPMC2_ORG_SCHEMA.md)`);
    return 2;
  }
  const f = args.flags;
  switch (args.command) {
    case "status":
      return status(ctx, f["tenant"] as string);
    case "backfill":
      return backfill(ctx, f["confirm"]);
    case "lifecycle":
      return lifecycle(ctx, args);
    default:
      return member(ctx, args);
  }
}

async function status(ctx: OrgAdminContext, tenant: string): Promise<number> {
  const { io, pool } = ctx;
  const org = await readOrg(pool, tenant);
  if (org === undefined) {
    io.err(`${tenant} har ingen organisasjonsprofil (finnes tenanten? kjør «backfill» for business-tenants uten profil)`);
    return 3;
  }
  const caps = orgLifecycleCapabilities(org.lifecycle_state);
  io.out("");
  io.out(`Organisasjon ${tenant}:`);
  io.out(`  relasjon:     ${org.ownership_relation}   eier: ${org.owner_person_id ?? "uavklart"}`);
  io.out(`  livssyklus:   ${org.lifecycle_state} (siden ${iso(org.lifecycle_changed_at)})   sesjoner tillatt: ${caps.sessions_allowed}   skriving tillatt: ${caps.writes_allowed}`);
  io.out(`  juridisk:     navn=${org.legal_name ?? "-"} registreringsnr=${org.registration_id ?? "-"} jurisdiksjon=${org.jurisdiction ?? "-"}`);
  const members = (await pool.query("SELECT person_id, role, org_roles, status, valid_from, valid_to, limits, membership_epoch::text AS membership_epoch FROM person_tenants WHERE tenant_id = $1 ORDER BY person_id", [tenant])).rows as MemberRow[];
  io.out(`  medlemmer (${members.length}):`);
  for (const m of members) {
    io.out(`    ${m.person_id}: status=${m.status} roller=[${m.org_roles.join(",")}] eldre-rolle=${m.role} epoke=${m.membership_epoch} vindu=${iso(m.valid_from)}..${iso(m.valid_to)} grenser=${JSON.stringify(m.limits)}`);
  }
  const events = (await pool.query("SELECT occurred_at, from_state, to_state, actor_kind, actor_person_id, reason, evidence_ref FROM org_lifecycle_events WHERE tenant_id = $1 ORDER BY occurred_at DESC, event_id DESC LIMIT 10", [tenant])).rows as Array<{ occurred_at: Date; from_state: string | null; to_state: string; actor_kind: string; actor_person_id: string | null; reason: string; evidence_ref: string | null }>;
  io.out(`  siste livssyklushendelser (${events.length}):`);
  for (const e of events) io.out(`    ${iso(e.occurred_at)} ${e.from_state ?? "(start)"} -> ${e.to_state} av ${e.actor_kind}${e.actor_person_id !== null ? `:${e.actor_person_id}` : ""} - ${e.reason}${e.evidence_ref !== null ? ` [${e.evidence_ref}]` : ""}`);
  io.out("");
  return 0;
}

async function backfill(ctx: OrgAdminContext, confirm: string | undefined): Promise<number> {
  const { io, pool } = ctx;
  const missing = await findBusinessTenantsWithoutOrgProfile(pool, 1000);
  io.out("");
  io.out(`Business-tenants uten organisasjonsprofil: ${missing.length}${missing.length > 0 ? ` (${missing.slice(0, 50).join(", ")}${missing.length > 50 ? ", ..." : ""})` : ""}`);
  if (confirm === undefined) {
    io.out("DRY-RUN: ingenting er skrevet. Bakfyllingen er idempotent (samme SQL som migrasjon 161). For å kjøre den: samme kommando med  --confirm backfill");
    return 0;
  }
  if (confirm !== "backfill") {
    io.err("--confirm må være NØYAKTIG ordet «backfill» - ingenting er skrevet");
    return 2;
  }
  try {
    const report = await backfillOrgProfiles(pool);
    io.out(`Bakfylling fullført: profiler ${report.profiles_before} -> ${report.profiles_after} (opprettet ${report.profiles_created}), hendelser opprettet ${report.events_created}, eiere satt ${report.owners_set}.`);
    io.out(report.profiles_created === 0 && report.events_created === 0 && report.owners_set === 0 ? "Ingenting å endre (idempotent)." : "Kjør kommandoen på nytt: en ny kjøring skal ikke endre noe.");
    return 0;
  } catch (err) {
    io.err(`avvist: ${(err as Error).message.slice(0, 300)} - ingenting er endret`);
    return 3;
  }
}

async function lifecycle(ctx: OrgAdminContext, args: OrgAdminArgs): Promise<number> {
  const { io, pool, owner } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const org = await readOrg(pool, tenant);
  if (org === undefined) {
    io.err(`${tenant} har ingen organisasjonsprofil - ingenting er endret`);
    return 3;
  }
  const to = f["to"] as string;
  if (!isOrgLifecycleState(to)) {
    io.err(`ukjent tilstand «${to.slice(0, 40)}»`);
    return 2;
  }
  const facts = Object.fromEntries(args.facts.map((fact) => [fact, true]));
  // Karensen kan aldri attesteres: den beregnes fra databasens tidspunkt (tjenesten overstyrer en oppgitt verdi), så dry-run kan ikke vurdere den.
  const decision = evaluateOrgLifecycleTransition({ from: org.lifecycle_state, to, reason: f["reason"], facts: { ...facts, cooling_off_elapsed: true }, evidence_ref: f["evidence-ref"] });
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): ${tenant}  ${org.lifecycle_state} -> ${to}`);
  io.out(`  begrunnelse: ${normalizeOrgReason(f["reason"]).ok ? "ok" : "ugyldig"}   attesterte fakta: [${args.facts.join(", ")}]${f["evidence-ref"] !== undefined ? `   evidens: ${f["evidence-ref"]}` : ""}`);
  if (!decision.ok) {
    const missing = decision.missing_facts !== undefined ? ` (mangler fakta: ${decision.missing_facts.join(", ")})` : "";
    io.out(`  vurdering: AVVIST av reglene - ${decision.code}${missing}`);
  } else {
    io.out(`  vurdering: lovlig. Etterpå: sesjoner tillatt=${decision.capabilities_after.sessions_allowed}, skriving tillatt=${decision.capabilities_after.writes_allowed}`);
  }
  if (org.lifecycle_state === "delete_pending" && to === "deleted") io.out("  MERK: karensen beregnes fra databasens tidspunkt ved utførelse (en oppgitt verdi teller aldri); er den ikke utløpt, avvises overgangen.");
  if (!ctx.membershipV2) io.out(`  ${OFF_NOTE}`);
  if (f["confirm"] === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre overgangen, kjør samme kommando med  --confirm ${tenant}`);
    return decision.ok ? 0 : 3;
  }
  if (f["confirm"] !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant}) - ingenting er skrevet`);
    return 2;
  }
  const outcome = await new OrgLifecycleService(pool).transition({ tenant_id: tenant, to, reason: f["reason"], facts, ...(f["evidence-ref"] !== undefined ? { evidence_ref: f["evidence-ref"] } : {}), actor_person_id: owner.owner_person_id });
  if (!outcome.ok) {
    io.err(`avvist: ${outcome.code}${outcome.missing_facts !== undefined ? ` (mangler: ${outcome.missing_facts.join(", ")})` : ""} - ingenting er endret`);
    return 3;
  }
  io.out(`Utført: ${outcome.from} -> ${outcome.to} (hendelse ${outcome.event_id}). Sesjoner tillatt=${outcome.capabilities_after.sessions_allowed}, skriving tillatt=${outcome.capabilities_after.writes_allowed}.`);
  io.out("Ingen data er slettet: sletting av en organisasjon er en senere pakke (HF3 §13.4); `deleted` er kun en registrert tilstand.");
  return 0;
}

async function member(ctx: OrgAdminContext, args: OrgAdminArgs): Promise<number> {
  const { io, pool, owner } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const person = f["person"] as string;
  const row = await readMember(pool, tenant, person);
  if (row === undefined) {
    io.err(`${person} er ikke medlem av ${tenant} - ingenting er endret`);
    return 3;
  }
  const base = { tenant_id: tenant, person_id: person, actor_person_id: owner.owner_person_id };
  const service = new MembershipService(pool);
  // Vurdering (ren logikk) og hvordan endringen utføres - ÉN gren per kommando.
  let describe: string;
  let verdict: string | null = null; // null = lovlig; ellers avvisningskoden
  let run: () => ReturnType<MembershipService["setStatus"]>;
  switch (args.command) {
    case "member-status": {
      const to = f["to"] as string;
      describe = `status ${row.status} -> ${to}`;
      const reason = normalizeOrgReason(f["reason"]);
      if (!isMembershipStatus(to)) verdict = "unknown_status";
      else if (to === row.status) verdict = "same_status";
      else if (!membershipTransitionAllowed(row.status, to)) verdict = "illegal_transition";
      else if (!reason.ok) verdict = reason.code;
      run = () => service.setStatus({ ...base, to, reason: f["reason"] });
      break;
    }
    case "member-roles": {
      const roles = (f["roles"] as string).split(",");
      const assignment = validateOrgRoleAssignment(roles);
      describe = `roller [${row.org_roles.join(",")}] -> [${assignment.ok ? assignment.roles.join(",") : roles.join(",")}]`;
      if (!assignment.ok) verdict = assignment.code;
      run = () => service.setRoles({ ...base, roles });
      break;
    }
    case "member-limits": {
      // formatet er allerede validert av parseren (`none` eller <beløp>:<VALUTA>)
      const raw = f["limit"] as string;
      const limits = raw === "none" ? {} : { approval_limit_minor: Number(raw.split(":")[0]), approval_currency: raw.split(":")[1] };
      describe = `grenser ${JSON.stringify(row.limits)} -> ${JSON.stringify(limits)}`;
      if (!parseMembershipLimits(limits).ok) verdict = "limits_invalid";
      run = () => service.setLimits({ ...base, limits });
      break;
    }
    default: {
      // formatet er allerede validert av parseren (ISO eller `none`), så verdiene er Date|null
      const from = parseWhen(f["valid-from"] as string) as Date | null;
      const to = parseWhen(f["valid-to"] as string) as Date | null;
      describe = `vindu ${iso(row.valid_from)}..${iso(row.valid_to)} -> ${from === null ? "ubegrenset" : from.toISOString()}..${to === null ? "ubegrenset" : to.toISOString()}`;
      if (from !== null && to !== null && to.getTime() <= from.getTime()) verdict = "validity_invalid";
      run = () => service.setValidity({ ...base, valid_from: from, valid_to: to });
    }
  }
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): ${person} i ${tenant} (epoke ${row.membership_epoch}, status ${row.status})`);
  io.out(`  ${describe}`);
  io.out(`  vurdering: ${verdict === null ? "lovlig (siste-eier-vernet kontrolleres under lås ved utførelse)" : `AVVIST av reglene - ${verdict}`}`);
  if (!ctx.membershipV2) io.out(`  ${OFF_NOTE}`);
  if (f["confirm"] === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre endringen, kjør samme kommando med  --confirm ${tenant}`);
    return verdict === null ? 0 : 3;
  }
  if (f["confirm"] !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant}) - ingenting er skrevet`);
    return 2;
  }
  const outcome = await run();
  if (!outcome.ok) {
    io.err(`avvist: ${outcome.code} - ingenting er endret`);
    return 3;
  }
  io.out(outcome.changed ? `Utført: epoke ${outcome.previous_epoch} -> ${outcome.membership_epoch}.` : `Ingen endring (samme verdi): epoken er fortsatt ${outcome.membership_epoch}.`);
  return 0;
}
