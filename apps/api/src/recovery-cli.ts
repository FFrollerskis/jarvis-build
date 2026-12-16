// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  RECOVERY_CONTACT_SECRET_KEY_RE, RECOVERY_TICKET_DEVICE_KINDS, RECOVERY_VERIFICATION_STEPS, SUCCESSION_CAPABILITIES, SUCCESSION_PROOF_KINDS, SUCCESSION_TRIGGERS, isSelfServiceRecoveryKind, isValidTenantIdInput, recoveryContactSecretKeys,
  type EnrollableDeviceKind, type RecoveryChannelKind
} from "@jarvis/contracts";
import type { RecoveryAdminService, RecoveryContactService, RecoveryService, SuccessionService } from "@jarvis/core";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K5/K6/K7): EIER-CLI for recovery, gjenopprettingskontakter og succession på NAS, skilt fra prosess-inngangen (`recovery-main.ts`) slik at den kan testes uten å starte en prosess. Samme autoritet som `org-admin`/`device-trust`/`authority-policy` (D-131): eierens
 * egen maskin med ADMIN-databasetilgang - aldri en nettverksrute (en kompromittert api/worker kan hverken godkjenne, fullføre eller gi en capability: runtime-rollen har kun SELECT på godkjenninger, succession-oppsett og capabilities).
 *
 * Kommandoer (første argument; alle skrivende er en DRY-RUN uten `--confirm <tenant-id>`):
 *   status [--tenant T] [--recovery R]                   les: åpne og siste recoveries (tilstand, kind, nedkjøling, steg, antall godkjenninger), aldri token, kontakt eller kilde
 *   request --tenant T --person P --kind K               starter en vanlig recovery som operatør (via operator_cli) og varsler
 *   approve --tenant T --recovery R                      operatørens egen godkjenning (kun vanlig recovery; en succession godkjennes aldri av operatøren)
 *   approve-signed --tenant T --recovery R (--file F|--stdin)   en SIGNERT godkjenning (org-eier for vanlig recovery, custodian for succession) som JSON; verifiseres mot databasen
 *   deny | cancel --tenant T --recovery R                avslår / avbryter en åpen recovery
 *   complete --tenant T --recovery R [--device-kind K] [--ttl-minutes N]   fullfører en godkjent vanlig recovery (innrullingsbillett via den eksisterende veien; hemmeligheten skrives ÉN gang)
 *   contact-add --tenant T --person P --kind sms|telegram [--secret-key RECOVERY_CONTACT_<16 hex>] [--secret-path /sti]   registrerer en peker (aldri verdien). Nøkkelnavnet er AVLEDET av (tenant, person, plass): uten --secret-key velger kommandoen den første ledige plassen og
 *                                                        SKRIVER UT navnet (også i dry-run), så verdien kan legges hos hemmelighetsleverandøren FØR --confirm; en kontakt under et bytte får alltid en egen plass
 *   contact-test / contact-confirm --code / contact-remove / contact-cancel-change --contact C --code rct_...   (den GAMLE kontaktens avbruddskode avbryter et pågående bytte)
 *   succession-enable | succession-disable --tenant T    aktiverer / nødstopper succession (disable avbryter en åpen succession)
 *   succession-custodian-add | succession-custodian-remove --tenant T --person P
 *   succession-start --tenant T --subject P --trigger X --proof-kind K --proof-ref R [--cooling-off-s N]
 *   succession-complete --tenant T --recovery R --capabilities a,b --days N        gir tidsbegrensede capabilities til godkjennerne
 *   succession-revoke --tenant T --recovery R [--person P]   tilbakekaller capabilities
 *   succession-simulate --tenant T --subject P [--capabilities a,b --days N --cooling-off-s N --now ISO]   tørrkjøring (ingen recovery, ingen sending; kun en revisjonsrad som bevis på øvelsen)
 *   succession-status --tenant T                         les: aktivering, custodians og capabilities
 *
 * UTSKRIFT (I-7): HVER linje går gjennom `terminalSafe` (MC-4a). Ukjente flagg og duplikater avvises. Verdier valideres strengt FØR noe skrives; databasevaktene (migrasjon 167) er siste ord.
 */
export interface RecoveryCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface RecoveryCliContext {
  /** ADMIN-pool (omgår RLS; kun lesing av status her; skriving går gjennom tjenestene). */
  adminPool: pg.Pool;
  recovery: Pick<RecoveryService, "requestAndAdvance" | "tick">;
  admin: Pick<RecoveryAdminService, "recordApproval" | "operatorDecision" | "cancelByOwner" | "complete">;
  succession: Pick<SuccessionService, "enableTenant" | "disableTenant" | "addCustodian" | "removeCustodian" | "start" | "complete" | "revokeCapabilities" | "simulate" | "activeCapabilities">;
  contacts: Pick<RecoveryContactService, "register" | "sendTest" | "confirmTest" | "remove" | "cancelChange">;
  io: RecoveryCliIo;
  readStdin(): Promise<string>;
  readFile(path: string): string;
  /** Operatøren som utfører (revisjon: `system:operator_cli`; en person-id når CLI-en kjøres av en kjent eier). */
  actor_ref?: string | undefined;
}

export class RecoveryCliUsageError extends Error {}

interface Spec {
  readonly flags: readonly string[];
  readonly required: readonly string[];
  readonly write: boolean;
  readonly switches?: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant", "recovery"], required: [], write: false },
  request: { flags: ["tenant", "person", "kind", "confirm"], required: ["tenant", "person", "kind"], write: true },
  approve: { flags: ["tenant", "recovery", "confirm"], required: ["tenant", "recovery"], write: true },
  "approve-signed": { flags: ["tenant", "recovery", "file", "confirm"], required: ["tenant", "recovery"], write: true, switches: ["stdin"] },
  deny: { flags: ["tenant", "recovery", "confirm"], required: ["tenant", "recovery"], write: true },
  cancel: { flags: ["tenant", "recovery", "confirm"], required: ["tenant", "recovery"], write: true },
  complete: { flags: ["tenant", "recovery", "device-kind", "ttl-minutes", "confirm"], required: ["tenant", "recovery"], write: true },
  "contact-add": { flags: ["tenant", "person", "kind", "secret-key", "secret-path", "confirm"], required: ["tenant", "person", "kind"], write: true },
  "contact-test": { flags: ["tenant", "contact", "confirm"], required: ["tenant", "contact"], write: true },
  "contact-confirm": { flags: ["tenant", "contact", "code", "confirm"], required: ["tenant", "contact", "code"], write: true },
  "contact-remove": { flags: ["tenant", "contact", "confirm"], required: ["tenant", "contact"], write: true },
  "contact-cancel-change": { flags: ["tenant", "contact", "code", "confirm"], required: ["tenant", "contact", "code"], write: true },
  "succession-enable": { flags: ["tenant", "confirm"], required: ["tenant"], write: true },
  "succession-disable": { flags: ["tenant", "confirm"], required: ["tenant"], write: true },
  "succession-custodian-add": { flags: ["tenant", "person", "confirm"], required: ["tenant", "person"], write: true },
  "succession-custodian-remove": { flags: ["tenant", "person", "confirm"], required: ["tenant", "person"], write: true },
  "succession-start": { flags: ["tenant", "subject", "trigger", "proof-kind", "proof-ref", "cooling-off-s", "confirm"], required: ["tenant", "subject", "trigger", "proof-kind", "proof-ref"], write: true },
  "succession-complete": { flags: ["tenant", "recovery", "capabilities", "days", "confirm"], required: ["tenant", "recovery", "capabilities"], write: true },
  "succession-revoke": { flags: ["tenant", "recovery", "person", "confirm"], required: ["tenant", "recovery"], write: true },
  "succession-simulate": { flags: ["tenant", "subject", "capabilities", "days", "cooling-off-s", "now"], required: ["tenant", "subject"], write: false },
  "succession-status": { flags: ["tenant"], required: [], write: false }
};

export interface RecoveryCliArgs {
  command: string;
  flags: Record<string, string>;
  stdin: boolean;
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const PERSON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RECOVERY_PATTERN = /^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTACT_PATTERN = /^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_KEY_PATTERN = RECOVERY_CONTACT_SECRET_KEY_RE;
const CANCEL_CODE_PATTERN = /^rct_[0-9a-f]{48}$/;
const SECRET_PATH_PATTERN = /^\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}(\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63})*)?$/;
const PROOF_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SIGNED_APPROVAL_MAX_BYTES = 16_384;

export function parseRecoveryCliArgs(argv: readonly string[]): RecoveryCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new RecoveryCliUsageError(`kommando mangler (${Object.keys(SPECS).join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new RecoveryCliUsageError(`ukjent kommando «${command.slice(0, 40)}»`);
  const flags: Record<string, string> = {};
  let stdin = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new RecoveryCliUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (spec.switches?.includes(key) === true) {
      if (stdin) throw new RecoveryCliUsageError(`--${key} er oppgitt flere ganger`);
      stdin = true;
      continue;
    }
    if (!spec.flags.includes(key)) throw new RecoveryCliUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${[...spec.flags, ...(spec.switches ?? [])].map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new RecoveryCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new RecoveryCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) if (flags[key] === undefined) throw new RecoveryCliUsageError(`--${key} er påkrevd for ${command}`);
  const check = (key: string, pattern: RegExp, hint: string): void => {
    if (flags[key] !== undefined && !pattern.test(flags[key] as string)) throw new RecoveryCliUsageError(`--${key}: ${hint}`);
  };
  check("tenant", TENANT_PATTERN, "må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  check("person", PERSON_PATTERN, "ugyldig person-id");
  check("subject", PERSON_PATTERN, "ugyldig person-id");
  check("recovery", RECOVERY_PATTERN, "ugyldig recovery-id (rec-<uuid>)");
  check("contact", CONTACT_PATTERN, "ugyldig kontakt-id (rcn-<uuid>)");
  check("secret-key", SECRET_KEY_PATTERN, "må være det AVLEDEDE navnet RECOVERY_CONTACT_<16 store hex> (utelat flagget, så velger kommandoen og skriver ut navnet)");
  if (command === "contact-cancel-change") check("code", CANCEL_CODE_PATTERN, "må være avbrytskoden (rct_ og 48 små hex-tegn) fra varselet til den gamle kontakten");
  check("secret-path", SECRET_PATH_PATTERN, "ugyldig sti");
  check("proof-ref", PROOF_REF_PATTERN, "en kort referanse (høyst 64 tegn; aldri selve beviset)");
  if (flags["kind"] !== undefined) {
    const known = command.startsWith("contact") ? ["sms", "telegram"] : ["lost_device", "new_passkey", "account_recovery"];
    if (!known.includes(flags["kind"])) throw new RecoveryCliUsageError(`--kind må være ${known.join(", ")}`);
  }
  // Kun ekte brukerenheter (samme lukkede tabell som andre-enhet): en tjeneste-, port- eller skriptklient kan aldri bli enheten en gjenopprettet person får tilbake.
  if (flags["device-kind"] !== undefined && !(RECOVERY_TICKET_DEVICE_KINDS as readonly string[]).includes(flags["device-kind"])) throw new RecoveryCliUsageError(`--device-kind må være en av ${RECOVERY_TICKET_DEVICE_KINDS.join(", ")}`);
  if (flags["trigger"] !== undefined && !(SUCCESSION_TRIGGERS as readonly string[]).includes(flags["trigger"])) throw new RecoveryCliUsageError(`--trigger må være en av ${SUCCESSION_TRIGGERS.join(", ")}`);
  if (flags["proof-kind"] !== undefined && !(SUCCESSION_PROOF_KINDS as readonly string[]).includes(flags["proof-kind"])) throw new RecoveryCliUsageError(`--proof-kind må være en av ${SUCCESSION_PROOF_KINDS.join(", ")}`);
  for (const key of ["days", "cooling-off-s", "ttl-minutes"]) {
    if (flags[key] !== undefined && !/^[0-9]{1,9}$/.test(flags[key] as string)) throw new RecoveryCliUsageError(`--${key} må være et heltall`);
  }
  if (flags["now"] !== undefined && Number.isNaN(Date.parse(flags["now"]))) throw new RecoveryCliUsageError("--now må være et tidspunkt (ISO 8601)");
  if (command === "approve-signed" && stdin === (flags["file"] !== undefined)) throw new RecoveryCliUsageError("oppgi NØYAKTIG én av --file <sti> og --stdin");
  return { command, flags, stdin };
}

const USAGE = `bruk: recovery-main.ts <${Object.keys(SPECS).join("|")}> ... (dry-run uten --confirm; se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)`;
const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_DENIED = 3;

const capabilityList = (raw: string): string[] => raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
const fmt = (value: unknown): string => (value instanceof Date ? value.toISOString() : value === null || value === undefined ? "-" : String(value));

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runRecoveryCli(argv: readonly string[], rawCtx: RecoveryCliContext): Promise<number> {
  const io: RecoveryCliIo = { out: (line) => rawCtx.io.out(terminalSafe(line)), err: (line) => rawCtx.io.err(terminalSafe(line)) };
  let args: RecoveryCliArgs;
  try {
    args = parseRecoveryCliArgs(argv);
  } catch (err) {
    if (!(err instanceof RecoveryCliUsageError)) throw err;
    io.err(err.message);
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const { command, flags } = args;
  const spec = SPECS[command] as Spec;
  const tenant = flags["tenant"];
  const ctx = rawCtx;
  if (tenant !== undefined && !isValidTenantIdInput(tenant)) {
    io.err("ugyldig tenant-id");
    return EXIT_USAGE;
  }

  /**
   * Kontaktnavnet (avledet av (tenant, person, plass)): oppgitt med `--secret-key` (MÅ være et av de ti avledede navnene), ellers den første plassen som ikke er i bruk av en ventende eller aktiv kontakt, ELLER av en kontakt som var aktiv og er fjernet siste 24 timer (fiks-runde 2, B-L2: en ny registrering er da et bytte, og tjenesten avviser samme plass: `same_slot`). En kontakt under et bytte får dermed alltid en EGEN hemmelighet
   * (den gamle kontakten beholder sin verdi og kan varsles om byttet). `null` = ingen ledig plass; `"invalid"` = oppgitt navn som ikke er avledet av dette subjektet.
   */
  const resolveContactKey = async (): Promise<string | null | "invalid"> => {
    const person = flags["person"] as string;
    const derived = recoveryContactSecretKeys(tenant as string, person);
    if (flags["secret-key"] !== undefined) return derived.includes(flags["secret-key"]) ? flags["secret-key"] : "invalid";
    const used = new Set(((await ctx.adminPool.query(
      "SELECT secret_key FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND (state IN ('pending_test', 'pending_change', 'active') OR (state = 'removed' AND activated_at IS NOT NULL AND removed_at > clock_timestamp() - interval '24 hours'))", [tenant, person]
    )).rows as Array<{ secret_key: string }>).map((r) => r.secret_key));
    return derived.find((key) => !used.has(key)) ?? null;
  };

  if (spec.write) {
    if (flags["confirm"] === undefined) {
      if (command === "contact-add") {
        // Dry-run skriver ut navnet verdien skal legges under (hos hemmelighetsleverandøren, FØR --confirm): registreringen krever at verdien er leselig.
        const key = await resolveContactKey();
        if (key === null || key === "invalid") {
          io.err(key === null ? "AVVIST: no_free_contact_slot (alle ti plassene er i bruk av ventende eller aktive kontakter, eller av en kontakt som er fjernet siste 24 timer)" : "AVVIST: secret_key_not_derived (navnet er ikke avledet av (tenant, person))");
          return EXIT_DENIED;
        }
        io.out(`Kontaktnavn: ${key}. Legg verdien (telefonnummer eller chat-id) hos hemmelighetsleverandøren under DETTE navnet (aldri i .env eller repoet), og kjør så kommandoen på nytt med --confirm ${tenant ?? "<tenant-id>"}.`);
      }
      io.out(`DRY-RUN: ${command} ${tenant ?? ""} ville bli utført. Kjør på nytt med --confirm ${tenant ?? "<tenant-id>"} for å utføre.`);
      return EXIT_OK;
    }
    if (flags["confirm"] !== tenant) {
      io.err("--confirm må være NØYAKTIG tenant-id-en");
      return EXIT_USAGE;
    }
  }

  const denied = (code: string): number => {
    io.err(`AVVIST: ${code}`);
    return EXIT_DENIED;
  };
  const done = (line: string): number => {
    io.out(line);
    return EXIT_OK;
  };
  const tenantId = tenant as string;

  switch (command) {
    case "status": {
      const rows = (await ctx.adminPool.query(
        `SELECT r.recovery_id, r.person_id, r.kind, r.state, r.initiated_via, r.requested_at, r.cooling_off_s, r.cooling_off_until, r.expires_at, r.verification_steps, r.last_reason_code,
                (SELECT count(*)::int FROM recovery_approvals a WHERE a.tenant_id = r.tenant_id AND a.recovery_id = r.recovery_id AND a.decision = 'approve') AS approvals
           FROM recovery_requests r WHERE ($1::text IS NULL OR r.tenant_id = $1) AND ($2::text IS NULL OR r.recovery_id = $2) ORDER BY r.requested_at DESC LIMIT 30`,
        [tenant ?? null, flags["recovery"] ?? null]
      )).rows as Array<Record<string, unknown>>;
      io.out(`${rows.length} recovery-forløp (nyeste først; aldri token, kontakt eller kilde):`);
      for (const row of rows) {
        const steps = (row["verification_steps"] as string[]).filter((s) => (RECOVERY_VERIFICATION_STEPS as readonly string[]).includes(s)).join(",") || "-";
        io.out(`  ${fmt(row["recovery_id"])} ${fmt(row["kind"])} ${fmt(row["state"])} via=${fmt(row["initiated_via"])} person=${fmt(row["person_id"])} bedt=${fmt(row["requested_at"])} nedkjøling=${fmt(row["cooling_off_s"])}s til=${fmt(row["cooling_off_until"])} utløper=${fmt(row["expires_at"])} godkjenninger=${fmt(row["approvals"])} steg=${steps} årsak=${fmt(row["last_reason_code"])}`);
      }
      return EXIT_OK;
    }
    case "request": {
      const kind = flags["kind"];
      if (!isSelfServiceRecoveryKind(kind)) return denied("kind_invalid");
      const out = await ctx.recovery.requestAndAdvance({ tenant_id: tenantId, person_id: flags["person"] as string, kind, via: "operator_cli" });
      return out.ok ? done(`Recovery ${out.recovery_id} (${out.kind}) er ${out.state}. Varsel sendt til plattform og eier; nedkjøling pågår. Revisjon: recovery.requested.`) : denied(out.code);
    }
    case "approve": {
      const out = await ctx.admin.operatorDecision({ tenant_id: tenantId, recovery_id: flags["recovery"] as string, decision: "approve" });
      return out.ok ? done(`Godkjent av operatør: ${out.state}. Revisjon: recovery.approved.`) : denied(out.code);
    }
    case "deny": {
      const out = await ctx.admin.operatorDecision({ tenant_id: tenantId, recovery_id: flags["recovery"] as string, decision: "deny" });
      return out.ok ? done(`Avslått: ${out.state}. Revisjon: recovery.denied.`) : denied(out.code);
    }
    case "cancel": {
      const out = await ctx.admin.cancelByOwner({ tenant_id: tenantId, recovery_id: flags["recovery"] as string });
      return out.ok ? done("Avbrutt (cancelled_by_owner). Revisjon: recovery.cancelled.") : denied("not_open");
    }
    case "approve-signed": {
      let text: string;
      try {
        text = args.stdin ? await ctx.readStdin() : ctx.readFile(flags["file"] as string);
      } catch {
        return denied("kunne_ikke_lese_godkjenningen");
      }
      if (Buffer.byteLength(text, "utf8") > SIGNED_APPROVAL_MAX_BYTES) return denied("godkjenningen_er_for_stor");
      let approval: unknown;
      try {
        approval = JSON.parse(text);
      } catch {
        return denied("ugyldig_json");
      }
      const out = await ctx.admin.recordApproval({ tenant_id: tenantId, recovery_id: flags["recovery"] as string, approval });
      return out.ok ? done(`Godkjenning registrert (${out.decision}): tilstand ${out.state}, ${out.approvals} godkjenning(er). Revisjon: recovery.approved.`) : denied(out.code);
    }
    case "complete": {
      const out = await ctx.admin.complete({
        tenant_id: tenantId, recovery_id: flags["recovery"] as string,
        ...(flags["device-kind"] !== undefined ? { device_kind: flags["device-kind"] as EnrollableDeviceKind } : {}), ...(flags["ttl-minutes"] !== undefined ? { ttl_minutes: Number(flags["ttl-minutes"]) } : {})
      });
      if (!out.ok) return denied(out.code);
      if (out.ticket !== undefined) {
        io.out(`Fullført (${out.action}). Innrullingsbillett (vises KUN nå; gyldig til ${out.ticket.expires_at.toISOString()}):`);
        io.out(out.ticket.secret);
        return EXIT_OK;
      }
      return done(`Fullført (${out.action}). Ingen billett (IdP-passnøkkelen er tilbakestilt). Revisjon: recovery.completed.`);
    }
    case "contact-add": {
      const key = await resolveContactKey();
      if (key === null) return denied("no_free_contact_slot");
      if (key === "invalid") return denied("secret_key_not_derived");
      const out = await ctx.contacts.register({
        tenant_id: tenantId, person_id: flags["person"] as string, kind: flags["kind"] as RecoveryChannelKind, secret_path: flags["secret-path"] ?? "/recovery/contacts", secret_key: key, actor_ref: ctx.actor_ref ?? "system:operator_cli"
      });
      return out.ok
        ? done(`Kontakt ${out.contact_id} registrert (${out.state}) med navnet ${key}. ${out.state === "pending_change" ? "Dette er et BYTTE: den nye kontakten aktiveres tidligst om 24 timer, etter bekreftet test og når den gamle kontakten har fått varselet. " : ""}Neste: contact-test og contact-confirm. Verdien (telefon/chat-id) står i hemmelighetsleverandøren under dette navnet, aldri i databasen.`)
        : denied(out.code);
    }
    case "contact-cancel-change": {
      const out = await ctx.contacts.cancelChange({ tenant_id: tenantId, contact_id: flags["contact"] as string, token: flags["code"] });
      return out.ok ? done("Byttet er avbrutt: den nye kontakten er fjernet og den gamle er uendret. Revisjon: recovery_contact.change_cancelled.") : denied("not_found");
    }
    case "contact-test": {
      const out = await ctx.contacts.sendTest(tenantId, flags["contact"] as string);
      return out.ok ? done("Testmelding sendt. Koden står kun i meldingen til kontakten.") : denied(out.code);
    }
    case "contact-confirm": {
      const out = await ctx.contacts.confirmTest(tenantId, flags["contact"] as string, flags["code"]);
      return out.ok ? done(`Bekreftet: kontakten er ${out.state}.`) : denied(out.code);
    }
    case "contact-remove": {
      const out = await ctx.contacts.remove(tenantId, flags["contact"] as string);
      return out.ok ? done("Kontakten er fjernet.") : denied("not_found");
    }
    case "succession-enable": {
      const out = await ctx.succession.enableTenant({ tenant_id: tenantId, ...(ctx.actor_ref !== undefined ? { by: ctx.actor_ref } : {}) });
      return out.ok ? done(out.changed ? "Succession er aktivert for tenanten. Revisjon: succession.tenant_enabled." : "Succession var allerede aktivert.") : denied(out.code);
    }
    case "succession-disable": {
      const out = await ctx.succession.disableTenant({ tenant_id: tenantId });
      return out.ok ? done(out.changed ? "Succession er deaktivert (en åpen succession er avbrutt). Gitte capabilities er urørt: bruk succession-revoke." : "Succession var ikke aktivert.") : denied(out.code);
    }
    case "succession-custodian-add": {
      const out = await ctx.succession.addCustodian({ tenant_id: tenantId, person_id: flags["person"] as string, ...(ctx.actor_ref !== undefined ? { by: ctx.actor_ref } : {}) });
      return out.ok ? done(out.changed ? "Custodian lagt til." : "Custodianen er allerede aktiv.") : denied(out.code);
    }
    case "succession-custodian-remove": {
      const out = await ctx.succession.removeCustodian({ tenant_id: tenantId, person_id: flags["person"] as string });
      return out.ok ? done(out.changed ? "Custodian fjernet." : "Custodianen var allerede fjernet.") : denied(out.code);
    }
    case "succession-start": {
      const out = await ctx.succession.start({
        tenant_id: tenantId, subject_person_id: flags["subject"] as string, trigger: flags["trigger"], proof_kind: flags["proof-kind"], proof_ref: flags["proof-ref"],
        ...(flags["cooling-off-s"] !== undefined ? { cooling_off_s: Number(flags["cooling-off-s"]) } : {})
      });
      return out.ok ? done(`Succession ${out.recovery_id} er ${out.state}. Plattformen, ALLE eiere og subjektet er varslet; to custodians må godkjenne etter nedkjølingen. Revisjon: succession.started.`) : denied(out.code);
    }
    case "succession-complete": {
      const out = await ctx.succession.complete({
        tenant_id: tenantId, recovery_id: flags["recovery"] as string, capabilities: capabilityList(flags["capabilities"] as string), ...(flags["days"] !== undefined ? { days: Number(flags["days"]) } : {})
      });
      return out.ok ? done(`Fullført: ${out.capabilities.join(", ")} i ${out.days} døgn til ${out.beneficiaries} custodians (utløper alltid). Revisjon: succession.completed.`) : denied(out.code);
    }
    case "succession-revoke": {
      const out = await ctx.succession.revokeCapabilities({ tenant_id: tenantId, recovery_id: flags["recovery"] as string, ...(flags["person"] !== undefined ? { person_id: flags["person"] } : {}) });
      return out.ok ? done(`${out.revoked} capability(er) tilbakekalt. Revisjon: succession.capabilities_revoked.`) : denied(out.code);
    }
    case "succession-simulate": {
      const out = await ctx.succession.simulate({
        tenant_id: tenantId, subject_person_id: flags["subject"] as string,
        ...(flags["capabilities"] !== undefined ? { capabilities: capabilityList(flags["capabilities"]) } : {}), ...(flags["days"] !== undefined ? { capability_days: Number(flags["days"]) } : {}),
        ...(flags["cooling-off-s"] !== undefined ? { cooling_off_s: Number(flags["cooling-off-s"]) } : {}), ...(flags["now"] !== undefined ? { now_ms: Date.parse(flags["now"]) } : {})
      });
      if (!out.ok) return denied(out.code);
      const sim = out.simulation;
      io.out(`TØRRKJØRING (ingenting opprettet eller sendt): ${sim.ready ? "KLAR" : "IKKE KLAR"}`);
      for (const check of sim.checks) io.out(`  ${check.ok ? "ok " : "FEIL"} ${check.code}`);
      io.out(`  tall: custodians=${sim.facts.custodians_active} distinkte_nøkler=${sim.facts.custodian_keys_distinct} eiere=${sim.facts.owners_notifiable}/${sim.facts.owners_total} plattformkanal=${sim.facts.platform_channel_ready ? "klar" : "mangler"}`);
      for (const entry of sim.timeline) io.out(`  ${new Date(entry.at_ms).toISOString()} ${entry.state}`);
      if (sim.capabilities_expire_at_ms !== null) io.out(`  capabilities utløper ${new Date(sim.capabilities_expire_at_ms).toISOString()}`);
      return EXIT_OK;
    }
    case "succession-status": {
      const config = (await ctx.adminPool.query("SELECT enabled, enabled_at, enabled_by FROM succession_tenants WHERE tenant_id = $1", [tenantId])).rows[0] as { enabled: boolean; enabled_at: Date | null; enabled_by: string } | undefined;
      const custodians = (await ctx.adminPool.query("SELECT person_id, status, added_at FROM succession_custodians WHERE tenant_id = $1 ORDER BY person_id", [tenantId])).rows as Array<{ person_id: string; status: string; added_at: Date }>;
      const caps = (await ctx.adminPool.query(
        "SELECT person_id, capability, capability_expires_at, revoked_at, (revoked_at IS NULL AND capability_expires_at > now()) AS active FROM succession_capabilities WHERE tenant_id = $1 ORDER BY person_id, capability", [tenantId]
      )).rows as Array<{ person_id: string; capability: string; capability_expires_at: Date; revoked_at: Date | null; active: boolean }>;
      io.out(`Succession: ${config?.enabled === true ? `aktivert ${fmt(config.enabled_at)} av ${config.enabled_by}` : "ikke aktivert"}`);
      io.out(`Custodians (${custodians.length}): ${custodians.map((c) => `${c.person_id}=${c.status}`).join(", ") || "-"}`);
      io.out(`Capabilities (${caps.length}; gyldige: ${SUCCESSION_CAPABILITIES.join(", ")}):`);
      for (const cap of caps) io.out(`  ${cap.person_id} ${cap.capability} utløper=${fmt(cap.capability_expires_at)} ${cap.revoked_at !== null ? "TILBAKEKALT" : cap.active ? "aktiv" : "utløpt"}`);
      return EXIT_OK;
    }
    default:
      return EXIT_USAGE;
  }
}
