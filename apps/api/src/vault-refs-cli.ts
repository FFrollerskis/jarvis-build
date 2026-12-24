// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomBytes } from "node:crypto";
import type pg from "pg";
import {
  MC_VAULT_V2_ENV, PER_ORG_UNSUPPORTED_CONNECTORS, ROTATION_TRIGGERS, SECRET_REF_ACTOR_RE, SECRET_REF_STATUSES, VAULT_CREDENTIAL_REF_RE, VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, VAULT_PURPOSE_RE, VAULT_RISK_CLASSES,
  buildVaultLocator, isRotationTrigger, isSecretRefId, isVaultEnvironment, parseVaultEnvironment, perOrgRegistrationProblem, rotationStatus, vaultLocatorHash, vaultV2ConfigProblems, vaultV2Mode, vaultV2Warnings,
  type PerOrgUnsupportedReason, type RotationAssessment, type RotationTrigger, type SecretRefReasonCode, type SecretRefRow, type SecretRefStatus, type VaultEnvironment, type VaultSignalSink
} from "@jarvis/contracts";
import { SecretRefRegistry, SecretRefRegistryError, redactForLog, type SecretRefInvalidReport } from "@jarvis/core";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC5b (HF3 MC-5 del b, K2/K6/K11): EIER-CLI for per-org-registeret over hemmelighetsreferanser (`secret_refs`) - KUN metadata: INGEN kommando leser, skriver eller viser en hemmelighetsverdi. Skilt fra prosess-inngangen (`vault-refs-main.ts`) så den kan testes uten
 * å starte en prosess. Samme autoritet som `org-admin`/`device-trust`/`authority-policy` (D-131): en EKSPLISITT eier-handling på eierens egen maskin med ADMIN-databasetilgang (`migrate`-tjenesten); ingenting kjører automatisk, ingen rute, ingen ny credential.
 *
 * Kommandoer (første argument):
 *   status            [--tenant <id>]                                        flaggets modus (JARVIS_MC_VAULT_V2) og miljøvakt; med --tenant: tellinger per status og rotasjon (skriver aldri)
 *   list              --tenant <id> [--environment <env>] [--status <status>]  les: refene med rotasjonsstatus (aldri lokator, aldri verdi)
 *   show              --tenant <id> --ref <sref_id>                          les: ett ref med hendelser (lokatoren vises KUN her, som eieren registrerte den)
 *   stale             --tenant <id> [--json]                                 rotasjonsrapport (levende refs som ikke er ok); --json = EV-17-vennlig fil uten navn, formål og lokator
 *   register          --tenant <id> --environment <env> --purpose <slug> --name <hvelvnavn> --risk-class A|B|C|D|special --job-classes <liste>
 *                     [--connector <id>] [--credential-ref <NAVN>] [--max-age-days <n>] (--last-rotated <ISO> | --rotation-unknown) [--confirm <tenant>]
 *                     WP-SECFIX3 (L4): avviser (exit 3, også i dry-run) connectorer der transporten leser global konfig ved siden av credentialen (refresh-OAuth, global base-URL, global leverandørkonto): `PER_ORG_UNSUPPORTED_CONNECTORS`.
 *   require-rotation  --tenant <id> --trigger <utløser> (--ref <id> | --connector <id> | --credential-ref <NAVN> | --all) [--environment <env>] [--confirm <tenant>]
 *   start-rotation    --tenant <id> --ref <id> [--confirm <ref>]             refet løses ikke mens verdien byttes (UTFØRELSEN mot leverandøren er DEFERRED: DU bytter verdien i hvelvet)
 *   complete-rotation --tenant <id> --ref <id> --rotated-at <ISO> [--confirm <ref>]   ny baseline; refet løses igjen
 *   fail-rotation     --tenant <id> --ref <id> [--confirm <ref>]
 *   revoke            --tenant <id> --ref <id> --reason <owner_decision|utløser> [--confirm <ref>]     løses aldri igjen; navnet faller ALDRI tilbake til den eldre stien
 *   retire            --tenant <id> --ref <id> --reason <owner_decision|superseded|no_longer_needed> [--confirm <ref>] [--confirm-name <NAVN>]   registreringen er slutt; navnet/lokatoren frigis (et ref MED statisk navn krever i tillegg --confirm-name <NAVN>:
 *                     navnet går tilbake til den eldre stien, og for et tilbakekalt ref er da den lekkede legacy-verdien i bruk igjen)
 *   sweep             --tenant <id> [--confirm <tenant>]                     kalenderforfall: `vault.rotation_overdue` (høyst én gang per døgn per ref); endrer aldri en status
 *
 * Rader som IKKE lar seg tolke (fiksrunde 2, N-L1): en rad der `created_at`/`status_changed_at` ikke er en tid klienten kan lese (kun etter at databasevaktene er omgått) hoppes over av registerlisten og er ikke med i `list`, `stale`, `status`,
 * `sweep` eller `require-rotation`. Hver av dem skriver da en tydelig ADVARSEL med antallet og ref-id-ene (aldri en verdi), og nødbremsen `require-rotation` gir exit 3 (den har IKKE nådd alle). Se runbooken, «Rad som ikke lar seg tolke».
 *
 * Sikkerhet: ALLE skrivende kommandoer er en DRY-RUN uten `--confirm` (selve operasjonen kjøres i en transaksjon som RULLES TILBAKE, så regler og databasevakter er de faktiske; ingenting blir værende, ingen revisjon, ingen signal). `--confirm` må være NØYAKTIG det kommandoen
 * oppgir (ref-id for operasjoner på ett ref, ellers tenant-id): typet bekreftelse. Ukjente flagg og duplikater avvises. All utskrift går gjennom `terminalSafe` (styre- og retningstegn vises som `\u{hex}`). Ingen verdi eksisterer her: lokatoren er en PEKER.
 */
export interface VaultRefsCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface VaultRefsCliContext {
  /** Den konfigurerte eieren (aktøren i hendelser og revisjon). */
  owner: { owner_person_id: string };
  /** ADMIN-pool (kun `migrate`): runtime-rollen har ingen skriverett til registeret. */
  pool: pg.Pool;
  /** Miljøet CLI-prosessen ser (til `status`). */
  env: Readonly<Record<string, string | undefined>>;
  io: VaultRefsCliIo;
  /** Lukket liste over connector-id-er (connector-registeret); utelatt = kun mønsteret kontrolleres. */
  knownConnectorIds?: ReadonlySet<string>;
  /** Hvilke statiske refs hver connector bruker (lukket liste); utelatt = ingen slik kontroll. */
  connectorCredentialRefs?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Statiske refs som aldri kan registreres (interne markører uten leverandør-secret). */
  reservedCredentialRefs?: ReadonlySet<string>;
  /**
   * WP-SECFIX3 (L4): connectorer en per-org-registrering IKKE kan fungere trygt for (transporten leser global konfig ved siden av credentialen). Utelatt = den kanoniske listen (`PER_ORG_UNSUPPORTED_CONNECTORS`): FAIL CLOSED, en ny inngang
   * uten feltet er like låst. Kun tester som bruker en av connectorene som kjent navn slipper listen (`new Map()`).
   */
  perOrgUnsupported?: ReadonlyMap<string, PerOrgUnsupportedReason>;
  now?: () => Date;
  signals?: VaultSignalSink;
}

export class VaultRefsCliUsageError extends Error {}

/** Connector-katalogen (id -> ref-navn) fra connector-registerets definisjoner: rene data, ingen verdier. */
export function connectorCatalogFrom(definitions: ReadonlyArray<{ id: string; credential_refs?: readonly string[]; optional_credential_refs?: readonly string[] }>): {
  knownConnectorIds: ReadonlySet<string>;
  connectorCredentialRefs: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const refs = new Map<string, ReadonlySet<string>>();
  for (const d of definitions) refs.set(d.id, new Set([...(d.credential_refs ?? []), ...(d.optional_credential_refs ?? [])]));
  return { knownConnectorIds: new Set(refs.keys()), connectorCredentialRefs: refs };
}

function guardedIo(io: VaultRefsCliIo): VaultRefsCliIo {
  return { out: (line) => io.out(terminalSafe(line)), err: (line) => io.err(terminalSafe(line)) };
}

/**
 * Maskinlesbar JSON (til en pipe/fil): linjeskift beholdes, men styre-, retnings- og usynlige tegn skrives som gyldige JSON-escapes (`\uXXXX`) i stedet for å nå terminalen rått. `JSON.stringify` escaper allerede styretegn under U+0020;
 * dette dekker resten (retningstegn, usynlige tegn) på samme liste som `terminalSafe`.
 */
export function jsonTerminalSafe(json: string): string {
  return json.split("\n").map((line) => {
    let out = "";
    for (let i = 0; i < line.length;) {
      const width = (line.codePointAt(i) as number) > 0xffff ? 2 : 1;
      const ch = line.slice(i, i + width);
      if (terminalSafe(ch) === ch) out += ch;
      else for (let k = 0; k < ch.length; k += 1) out += `\\u${ch.charCodeAt(k).toString(16).padStart(4, "0")}`;
      i += width;
    }
    return out;
  }).join("\n");
}

interface Spec {
  /** Flagg med verdi. */
  flags: readonly string[];
  /** Flagg uten verdi (`--json`, `--all`, `--rotation-unknown`). */
  bool?: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: [] },
  list: { flags: ["tenant", "environment", "status"], required: ["tenant"] },
  show: { flags: ["tenant", "ref"], required: ["tenant", "ref"] },
  stale: { flags: ["tenant"], bool: ["json"], required: ["tenant"] },
  register: {
    flags: ["tenant", "environment", "purpose", "name", "risk-class", "job-classes", "connector", "credential-ref", "max-age-days", "last-rotated", "confirm"], bool: ["rotation-unknown"],
    required: ["tenant", "environment", "purpose", "name", "risk-class", "job-classes"]
  },
  "require-rotation": { flags: ["tenant", "trigger", "ref", "connector", "credential-ref", "environment", "confirm"], bool: ["all"], required: ["tenant", "trigger"] },
  "start-rotation": { flags: ["tenant", "ref", "confirm"], required: ["tenant", "ref"] },
  "complete-rotation": { flags: ["tenant", "ref", "rotated-at", "confirm"], required: ["tenant", "ref", "rotated-at"] },
  "fail-rotation": { flags: ["tenant", "ref", "confirm"], required: ["tenant", "ref"] },
  revoke: { flags: ["tenant", "ref", "reason", "confirm"], required: ["tenant", "ref", "reason"] },
  retire: { flags: ["tenant", "ref", "reason", "confirm", "confirm-name"], required: ["tenant", "ref", "reason"] },
  sweep: { flags: ["tenant", "confirm"], required: ["tenant"] }
};

export const VAULT_REFS_COMMANDS: readonly string[] = Object.freeze(Object.keys(SPECS));

const REVOKE_REASONS: readonly string[] = ["owner_decision", ...ROTATION_TRIGGERS];
const RETIRE_REASONS: readonly string[] = ["owner_decision", "superseded", "no_longer_needed"];

export interface VaultRefsCliArgs {
  command: string;
  flags: Record<string, string>;
  bools: ReadonlySet<string>;
}

/** En dato i ISO-form: `YYYY-MM-DD` (00:00 UTC) eller `YYYY-MM-DDTHH:MM[:SS[.fff]]Z|+HH:MM`. Alt annet (lokal tid uten sone, «i går») avvises. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
function parseInstant(raw: string): Date | null {
  if (!ISO_INSTANT.test(raw)) return null;
  const ms = Date.parse(raw.length === 10 ? `${raw}T00:00:00.000Z` : raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function parseVaultRefsCliArgs(argv: readonly string[]): VaultRefsCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new VaultRefsCliUsageError(`kommando mangler (${VAULT_REFS_COMMANDS.join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new VaultRefsCliUsageError(`ukjent kommando «${command.slice(0, 40)}» (${VAULT_REFS_COMMANDS.join(", ")})`);
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new VaultRefsCliUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (spec.bool?.includes(key) === true) {
      if (bools.has(key)) throw new VaultRefsCliUsageError(`--${key} er oppgitt flere ganger`);
      bools.add(key);
      continue;
    }
    if (!spec.flags.includes(key)) throw new VaultRefsCliUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${[...spec.flags, ...(spec.bool ?? [])].map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new VaultRefsCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new VaultRefsCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new VaultRefsCliUsageError(`--${key} er påkrevd for ${command}`);
  }
  // verdier: strenge mønstre (feil verdi avvises FØR databasen; verdien gjentas aldri i meldingen)
  const bad = (key: string, why: string): never => {
    throw new VaultRefsCliUsageError(`--${key} ${why}`);
  };
  if (flags["tenant"] !== undefined && flags["tenant"].trim() === "") bad("tenant", "må være en ikke-tom id");
  if (flags["ref"] !== undefined && !isSecretRefId(flags["ref"])) bad("ref", "må være en ref-id (sref_ og 26 tegn)");
  if (flags["environment"] !== undefined && !isVaultEnvironment(flags["environment"])) bad("environment", `må være ${VAULT_ENVIRONMENTS.join(", ")}`);
  if (flags["status"] !== undefined && !(SECRET_REF_STATUSES as readonly string[]).includes(flags["status"])) bad("status", `må være ${SECRET_REF_STATUSES.join(", ")}`);
  if (flags["purpose"] !== undefined && !VAULT_PURPOSE_RE.test(flags["purpose"])) bad("purpose", "må være en liten slug (a-z, 0-9, _; 2-40 tegn)");
  if (flags["connector"] !== undefined && !VAULT_PURPOSE_RE.test(flags["connector"])) bad("connector", "må være en connector-id (a-z, 0-9, _; 2-40 tegn)");
  if (flags["credential-ref"] !== undefined && !VAULT_CREDENTIAL_REF_RE.test(flags["credential-ref"])) bad("credential-ref", "må være et statisk ref-NAVN (store bokstaver, siffer og _; 3-81 tegn) - aldri en verdi");
  if (flags["risk-class"] !== undefined && !(VAULT_RISK_CLASSES as readonly string[]).includes(flags["risk-class"])) bad("risk-class", `må være ${VAULT_RISK_CLASSES.join(", ")}`);
  if (flags["trigger"] !== undefined && !isRotationTrigger(flags["trigger"])) bad("trigger", `må være ${ROTATION_TRIGGERS.join(", ")}`);
  if (flags["max-age-days"] !== undefined && !/^[1-9]\d{0,2}$/.test(flags["max-age-days"])) bad("max-age-days", "må være et helt tall 1-365");
  for (const key of ["last-rotated", "rotated-at"]) {
    if (flags[key] !== undefined && parseInstant(flags[key] as string) === null) bad(key, "må være en ISO-dato (ÅÅÅÅ-MM-DD eller ÅÅÅÅ-MM-DDTTT:MM:SSZ)");
  }
  if (flags["job-classes"] !== undefined) {
    const list = flags["job-classes"].split(",");
    if (list.some((c) => !(VAULT_JOB_CLASSES as readonly string[]).includes(c)) || new Set(list).size !== list.length) bad("job-classes", `må være en liste uten duplikater av ${VAULT_JOB_CLASSES.join(", ")}`);
  }
  if (flags["name"] !== undefined) {
    // navnet bygges inn i lokatoren `orgs/<tenant>/<miljø>/<navn>` ved registrering; her kun formen (selve lokatoren valideres av registeret)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(flags["name"]) || flags["name"].includes("..")) bad("name", "må være et hvelvnavn (bokstaver, siffer, . _ -; 1-64 tegn, ikke ..)");
  }
  if (command === "register") {
    if (flags["last-rotated"] === undefined && !bools.has("rotation-unknown")) throw new VaultRefsCliUsageError("oppgi --last-rotated <ISO> (siste kjente rotasjon) ELLER --rotation-unknown (ukjent: refet står som stale til første rotasjon)");
    if (flags["last-rotated"] !== undefined && bools.has("rotation-unknown")) throw new VaultRefsCliUsageError("--last-rotated og --rotation-unknown kan ikke brukes sammen");
    if (flags["risk-class"] === "special" && flags["max-age-days"] !== undefined) throw new VaultRefsCliUsageError("--max-age-days kan ikke brukes med --risk-class special (ingen kalenderrotasjon)");
  }
  if (command === "require-rotation") {
    const targets = ["ref", "connector", "credential-ref"].filter((k) => flags[k] !== undefined).length + (bools.has("all") ? 1 : 0);
    if (targets !== 1) throw new VaultRefsCliUsageError("oppgi NØYAKTIG ett omfang: --ref <id>, --connector <id>, --credential-ref <NAVN> eller --all");
    if (flags["ref"] !== undefined && flags["environment"] !== undefined) throw new VaultRefsCliUsageError("--environment kan ikke brukes sammen med --ref");
  }
  if (command === "revoke" && !REVOKE_REASONS.includes(flags["reason"] as string)) throw new VaultRefsCliUsageError(`--reason må være ${REVOKE_REASONS.join(", ")}`);
  if (command === "retire" && !RETIRE_REASONS.includes(flags["reason"] as string)) throw new VaultRefsCliUsageError(`--reason må være ${RETIRE_REASONS.join(", ")}`);
  return { command, flags, bools };
}

const iso = (d: string | null): string => d ?? "-";
const DAY_MS = 86_400_000;
const ageText = (r: RotationAssessment): string => (r.status === "special" ? "special (ingen kalender)" : r.age_ms === null ? "alder ukjent" : `${Math.floor(r.age_ms / DAY_MS)} d av maks ${r.max_age_days} d`);
const rotationOf = (row: SecretRefRow, now: Date): RotationAssessment => rotationStatus({ risk_class: row.risk_class, last_rotated_at: row.last_rotated_at, now, row_max_age_days: row.rotation_max_age_days });

/**
 * Dry-run: operasjonen kjøres på den ekte databasen i en transaksjon som RULLES TILBAKE (COMMIT blir ROLLBACK): regler og databasevakter er de faktiske, ingenting blir værende. Fiks-runde 1 (A-L3): FØR tilbakerullingen kjøres `SET CONSTRAINTS ALL IMMEDIATE`, så de UTSATTE
 * constraint-triggerne (hendelseskravet: «registrering/statusskifte uten hendelse») evalueres nå og en brutt regel gir samme avvisning som en ekte kjøring (exit 3) - uten dette ville dry-run kalt noe «lovlig» som COMMIT ville avvist.
 */
function rollbackPool(pool: pg.Pool): pg.Pool {
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (text: unknown, values?: unknown) => {
          if (typeof text === "string" && text.trim().toUpperCase() === "COMMIT") {
            await client.query("SET CONSTRAINTS ALL IMMEDIATE");
            return client.query("ROLLBACK");
          }
          return client.query(text as never, values as never);
        },
        release: () => client.release()
      };
    }
  } as unknown as pg.Pool;
}

const REGISTRY_CODE_TEXT: Readonly<Record<string, string>> = {
  input_invalid: "inndata avvist av reglene", value_like: "teksten ligner en verdi (en hemmelighet hører aldri hjemme her; bruk et kort NAVN)", actor_invalid: "aktøren er ugyldig", correlation_invalid: "korrelasjonen er ugyldig",
  reason_invalid: "årsaken er ikke tillatt for denne handlingen", trigger_invalid: "utløseren er ukjent", tenant_not_found: "tenanten finnes ikke", ref_not_found: "refet finnes ikke i denne tenanten",
  transition_illegal: "statusovergangen er ikke lovlig fra refets nåværende status", connector_unknown: "connectoren finnes ikke i connector-registeret", connector_ref_mismatch: "den statiske refen hører ikke til denne connectoren",
  credential_ref_reserved: "den statiske refen er reservert (intern markør)", conflict: "lokatoren eller det statiske navnet er allerede registrert på et levende ref", rotated_at_invalid: "rotasjonsdatoen er ugyldig (må være senere enn forrige og ikke i fremtiden)"
};

/** WP-SECFIX3 (L4): hvorfor en per-org-registrering avvises, per årsakskode (kodene kommer fra `PerOrgUnsupportedReason`; teksten er alltid en av disse, aldri brukerinput). */
const PER_ORG_UNSUPPORTED_TEXT: Readonly<Record<PerOrgUnsupportedReason, string>> = {
  refresh_oauth_global: "connectoren fornyer tilgangen via en GLOBAL refresh-/app-konfig; en per-org-verdi kan ikke fornyes eller rotasjonsskrives uten å røre den globale konfigen",
  base_url_global: "connectoren sender til en GLOBALT konfigurert adresse; en per-org-verdi ville blitt sendt til eierens adresse",
  provider_global: "connectorens transport bruker en GLOBAL leverandørkonfig og ignorerer verdien den får; en per-org-verdi ville ikke blitt brukt"
};

function refused(io: VaultRefsCliIo, err: unknown): number {
  if (err instanceof SecretRefRegistryError) {
    io.err(`avvist: ${err.code}${err.problems.length > 0 ? ` (${err.problems.join(", ")})` : ""}: ${REGISTRY_CODE_TEXT[err.code] ?? "avvist"} - ingenting er endret`);
    return 3;
  }
  // En databasefeil kan bære verdier (en rad, en melding): skann FØRST, kutt etterpå (aldri `message.slice`).
  io.err(`avvist: ${redactForLog(err instanceof Error ? err.message : String(err), 300)} - ingenting er endret`);
  return 3;
}

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runVaultRefsCli(argv: readonly string[], rawCtx: VaultRefsCliContext): Promise<number> {
  const ctx: RunCtx = { ...rawCtx, io: guardedIo(rawCtx.io), unreadable: new UnreadableRows() };
  const { io } = ctx;
  let args: VaultRefsCliArgs;
  try {
    args = parseVaultRefsCliArgs(argv);
  } catch (err) {
    if (!(err instanceof VaultRefsCliUsageError)) throw err;
    io.err(err.message);
    io.err(`bruk: vault-refs-main.ts <${VAULT_REFS_COMMANDS.join("|")}> --tenant <id> ... (dry-run uten --confirm; se docs/runbooks/WPMC5B_VAULT_V2.md)`);
    return 2;
  }
  const actor = `person:${ctx.owner.owner_person_id}`;
  if (!SECRET_REF_ACTOR_RE.test(actor)) {
    io.err("eier-id-en kan ikke brukes som aktør i registeret (tillatte tegn: bokstaver, siffer, _ . : -) - ingenting er endret");
    return 2;
  }
  try {
    switch (args.command) {
      case "status": return await status(ctx, args);
      case "list": return await list(ctx, args);
      case "show": return await show(ctx, args);
      case "stale": return await stale(ctx, args, rawCtx.io);
      case "register": return await register(ctx, args, actor);
      case "require-rotation": return await requireRotation(ctx, args, actor);
      case "sweep": return await sweep(ctx, args);
      default: return await refOperation(ctx, args, actor);
    }
  } catch (err) {
    return refused(io, err);
  }
}

/**
 * Rader som IKKE lot seg tolke (N-L1, fiksrunde 2). `registry.list` hopper over en rad den ikke kan lese og melder den via `onInvalid`; CLI-en samler meldingene (kun ref-id eller «-», art og kolonnenavn fra en lukket liste; aldri en verdi) så hver
 * kommando som leser via `list` kan si fra at resultatet IKKE er komplett. En rad med en ugyldig NULLBAR tid (`time_invalid`) er med i resultatet (tiden er ukjent: `alder ukjent`/`stale`) og telles ikke her.
 */
class UnreadableRows {
  private reports: SecretRefInvalidReport[] = [];

  readonly sink = (report: SecretRefInvalidReport): void => {
    this.reports.push(report);
  };

  /** Nullstilles FØR hver kjøring mot registeret (plan og utført kjøring leser hver sin liste: samme rad telles aldri to ganger). */
  reset(): void {
    this.reports = [];
  }

  /** Ref-id-ene (eller «-» når id-en selv ikke er en gyldig ref-id) til radene som IKKE er med i det siste resultatet. */
  skipped(): string[] {
    return this.reports.filter((r) => r.kind === "row_invalid").map((r) => r.secret_ref_id ?? "-");
  }
}

/** Konteksten én kommando kjører i: den offentlige konteksten pluss samleren for rader som ikke lot seg tolke. */
interface RunCtx extends VaultRefsCliContext {
  readonly unreadable: UnreadableRows;
}

const UNREADABLE_SHOWN = 5;
const unreadableIds = (ids: readonly string[]): string => `${ids.slice(0, UNREADABLE_SHOWN).join(", ")}${ids.length > UNREADABLE_SHOWN ? ` og ${ids.length - UNREADABLE_SHOWN} til` : ""}`;
const UNREADABLE_HELP = "docs/runbooks/WPMC5B_VAULT_V2.md, «Rad som ikke lar seg tolke»";

/**
 * Sier fra (én linje, norsk) at rader IKKE lot seg tolke og dermed IKKE er med i resultatet; tom når alle rader ble lest. Maskinlesbar utskrift (`--json`) får linjen på stderr, så stdout fortsatt er gyldig JSON.
 */
function warnUnreadable(ctx: RunCtx, toStderr = false): void {
  const ids = ctx.unreadable.skipped();
  if (ids.length === 0) return;
  (toStderr ? ctx.io.err : ctx.io.out)(`  ADVARSEL: rader som IKKE lot seg tolke og IKKE er med i dette resultatet: ${ids.length} (ref-id: ${unreadableIds(ids)}). De kan ikke tilbakekalles, roteres eller vurderes via dette verktøyet; eieren må reparere dem i databasen (${UNREADABLE_HELP}).`);
}

/** Nødbremsen: en rad som ikke lot seg tolke er IKKE nådd av kjøringen (exit 3 settes av kalleren). */
function warnBrakeIncomplete(ctx: RunCtx, executed: boolean): void {
  const ids = ctx.unreadable.skipped();
  if (ids.length === 0) return;
  ctx.io.out(`  NØDBREMSEN HAR IKKE NÅDD ALLE: rader som IKKE lot seg tolke og IKKE er med i ${executed ? "kjøringen" : "planen"}: ${ids.length} (ref-id: ${unreadableIds(ids)}). De er ikke endret og kan ikke tilbakekalles eller roteres via dette verktøyet (exit 3); reparer dem i databasen (${UNREADABLE_HELP}) og kjør kommandoen på nytt.`);
}

function registryFor(ctx: RunCtx, pool: pg.Pool, withSignals: boolean): SecretRefRegistry {
  return new SecretRefRegistry(pool, {
    ...(withSignals && ctx.signals !== undefined ? { signals: ctx.signals } : {}), ...(ctx.now !== undefined ? { now: ctx.now } : {}), ...(ctx.knownConnectorIds !== undefined ? { knownConnectorIds: ctx.knownConnectorIds } : {}),
    ...(ctx.connectorCredentialRefs !== undefined ? { connectorCredentialRefs: ctx.connectorCredentialRefs } : {}), ...(ctx.reservedCredentialRefs !== undefined ? { reservedCredentialRefs: ctx.reservedCredentialRefs } : {}),
    onInvalid: ctx.unreadable.sink
  });
}
const nowOf = (ctx: VaultRefsCliContext): Date => (ctx.now ?? (() => new Date()))();
const correlation = (): string => `cli_${randomBytes(6).toString("hex")}`;

// ---------------------------------------------------------------------------------------------------------------------------------------------- lesing

async function status(ctx: RunCtx, args: VaultRefsCliArgs): Promise<number> {
  const { io, env } = ctx;
  const mode = vaultV2Mode(env);
  const problems = vaultV2ConfigProblems(env);
  const environment = parseVaultEnvironment(env["JARVIS_ENV"]);
  io.out("");
  io.out("Vault v2 (WP-MC5b): per-org hemmelighetsreferanser");
  io.out(`  flagg ${MC_VAULT_V2_ENV} (sett fra migrate-tjenesten; api og worker har sin egen): ${problems.includes("vault_mode_invalid") ? "UGYLDIG verdi (api og worker nekter å starte)" : mode}`);
  io.out(`  prosessmiljø (JARVIS_ENV): ${environment ?? "ikke satt eller ukjent (dev, staging, prod, recovery)"}`);
  io.out(`  konfigurasjonsproblemer: ${problems.length === 0 ? "ingen" : problems.join(", ")}`);
  const warnings = vaultV2Warnings(env);
  if (warnings.length > 0) io.out(`  advarsler: ${warnings.join(", ")}`);
  if (problems.includes("vault_infisical_env_missing") || problems.includes("vault_infisical_env_mismatch") || warnings.length > 0) {
    io.out("  INFISICAL_ENV: enforce krever den EKSPLISITT og lik JARVIS_ENV; flytt/kopier de eldre (uregistrerte) hemmelighetene til Infisical-miljøet = JARVIS_ENV FØR enforce (eierhandling, runbook §10).");
  }
  io.out(mode === "off" ? "  AV: resolveren kjører ikke; registeret kan likevel vedlikeholdes (rollback = flagget off + restart; registeret blir liggende)." : mode === "observe" ? "  observe: resolveren beregner og reviderer vault.would_deny, men bruker alltid den eldre stien." : "  enforce: styrte refs løses via per-org-hvelvet (uten kilde for maskinidentiteter nektes de: credential_unavailable).");
  const tenant = args.flags["tenant"];
  if (tenant === undefined) {
    io.out("  oppgi --tenant <id> for tellinger.");
    io.out("");
    return 0;
  }
  const rows = await registryFor(ctx, ctx.pool, false).list(tenant);
  const now = nowOf(ctx);
  const byStatus = new Map<string, number>();
  const byEnv = new Map<string, number>();
  const rot = new Map<string, number>();
  for (const r of rows) {
    byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
    byEnv.set(r.environment, (byEnv.get(r.environment) ?? 0) + 1);
    if (r.status === "active" || r.status === "rotation_required" || r.status === "rotating") rot.set(rotationOf(r, now).status, (rot.get(rotationOf(r, now).status) ?? 0) + 1);
  }
  const fmt = (m: Map<string, number>, order: readonly string[]): string => (m.size === 0 ? "ingen" : order.filter((k) => m.has(k)).map((k) => `${k}=${m.get(k)}`).join(", "));
  io.out(`  refs i ${tenant}: ${rows.length}`);
  io.out(`    per status: ${fmt(byStatus, SECRET_REF_STATUSES)}`);
  io.out(`    per miljø: ${fmt(byEnv, VAULT_ENVIRONMENTS)}`);
  io.out(`    levende refs per rotasjonsstatus: ${fmt(rot, ["ok", "due_soon", "overdue", "stale", "special"])}`);
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

const LIST_MAX = 200;

async function list(ctx: RunCtx, args: VaultRefsCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const environment = args.flags["environment"] as VaultEnvironment | undefined;
  const statusFilter = args.flags["status"] as SecretRefStatus | undefined;
  const rows = await registryFor(ctx, ctx.pool, false).list(tenant, { ...(environment !== undefined ? { environment } : {}), ...(statusFilter !== undefined ? { statuses: [statusFilter] } : {}) });
  const now = nowOf(ctx);
  io.out("");
  io.out(`Refs i ${tenant}${environment !== undefined ? `, miljø ${environment}` : ""}${statusFilter !== undefined ? `, status ${statusFilter}` : ""} (${Math.min(rows.length, LIST_MAX)}${rows.length > LIST_MAX ? "+" : ""}):`);
  for (const r of rows.slice(0, LIST_MAX)) {
    const rot = rotationOf(r, now);
    io.out(`  ${r.secret_ref_id}  ${r.environment}  klasse ${r.risk_class}  ${r.status}  rotasjon=${rot.status} (${ageText(rot)})  connector=${r.connector_id ?? "-"}  statisk ref=${r.credential_ref ?? "-"}  formål=${r.purpose}`);
  }
  if (rows.length > LIST_MAX) io.out(`  ... flere enn ${LIST_MAX}: bruk --environment eller --status for å avgrense`);
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

async function show(ctx: RunCtx, args: VaultRefsCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const refId = args.flags["ref"] as string;
  const registry = registryFor(ctx, ctx.pool, false);
  const row = await registry.get(tenant, refId);
  if (row === null) {
    io.err(`${refId} finnes ikke i ${tenant}`);
    return 3;
  }
  const rot = rotationOf(row, nowOf(ctx));
  io.out("");
  io.out(`${row.secret_ref_id} i ${row.tenant_id}`);
  io.out(`  miljø=${row.environment}  klasse=${row.risk_class}  status=${row.status} (endret ${row.status_changed_at})`);
  io.out(`  formål=${row.purpose}  connector=${row.connector_id ?? "-"}  statisk ref=${row.credential_ref ?? "-"}  jobbklasser=${row.allowed_job_classes.join(",")}`);
  io.out(`  lokator=${row.vault_locator} (hash ${vaultLocatorHash(row.vault_locator)})  - en PEKER i hvelvet, aldri en verdi`);
  io.out(`  rotasjon=${rot.status} (${ageText(rot)}), siste rotasjon ${iso(row.last_rotated_at)}, frist ${iso(rot.deadline)}, maks-alder ${row.rotation_max_age_days ?? "ingen (special)"} d`);
  io.out(`  opprettet ${row.created_at}  sist brukt ${iso(row.last_used_at)}`);
  const events = await registry.events(tenant, refId);
  io.out(`  hendelser (${events.length}):`);
  for (const e of events.slice(-50)) io.out(`    ${e.occurred_at}  ${e.event_type}  ${e.from_status ?? "-"} -> ${e.to_status}  årsak=${e.reason_code}  aktør=${e.actor}${e.correlation !== null ? `  korrelasjon=${e.correlation}` : ""}`);
  io.out("");
  return 0;
}

async function stale(ctx: RunCtx, args: VaultRefsCliArgs, rawIo: VaultRefsCliIo): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const now = nowOf(ctx);
  const rows = (await registryFor(ctx, ctx.pool, false).list(tenant)).filter((r) => r.status === "active" || r.status === "rotation_required" || r.status === "rotating");
  const findings = rows
    .map((r) => ({ r, rot: rotationOf(r, now) }))
    .filter(({ r, rot }) => r.status !== "active" || (rot.status !== "ok" && rot.status !== "special"));
  if (args.bools.has("json")) {
    // Filkontrakten (versjonert): KUN id, klasse, miljø, status/rotasjon og dager. Ingen lokator, ingen navn eller formål, ingen statisk ref.
    const report = {
      schema: "vault-stale-report/v1", generated_at: now.toISOString(), tenant_id: tenant,
      counts: { live: rows.length, findings: findings.length },
      findings: findings.map(({ r, rot }) => ({
        secret_ref_id: r.secret_ref_id, environment: r.environment, risk_class: r.risk_class, connector_id: r.connector_id, status: r.status, rotation_status: rot.status,
        age_days: rot.age_ms === null ? null : Math.floor(rot.age_ms / DAY_MS), max_age_days: rot.max_age_days, deadline: rot.deadline
      }))
    };
    rawIo.out(jsonTerminalSafe(JSON.stringify(report, null, 2)));
    warnUnreadable(ctx, true);
    return 0;
  }
  io.out("");
  io.out(`Rotasjon i ${tenant}: ${rows.length} levende refs, ${findings.length} trenger oppmerksomhet`);
  for (const { r, rot } of findings) io.out(`  ${r.secret_ref_id}  ${r.environment}  klasse ${r.risk_class}  status=${r.status}  rotasjon=${rot.status} (${ageText(rot)})  connector=${r.connector_id ?? "-"}`);
  if (findings.length === 0) io.out("  ingen");
  warnUnreadable(ctx);
  io.out("  Kalenderen er en MÅLING (varsling og EV-17), ikke en sperre: eieren er suveren (D-41). Rotasjon utføres av DEG i hvelvet; ingen leverandør-utførelse er bygget (DEFERRED).");
  io.out("");
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- skriving

/** En ekstra, typet bekreftelse (B-L7): flagget MÅ oppgis med NØYAKTIG `value` for at kommandoen utføres (dry-run viser hva som må skrives). */
interface ExtraConfirmation {
  readonly flag: string;
  readonly value: string;
  readonly given: string | undefined;
}

/** `describe` kan melde en exit-kode (en delvis feilet kjøring er aldri «ok»); en vanlig `io.out(...)` som retur (void, eller tallet en test-`push` gir) er ALDRI en exit-kode. */
interface CliExit {
  readonly exit: number;
}
const exitOf = (value: unknown): number => (typeof value === "object" && value !== null && typeof (value as CliExit).exit === "number" ? (value as CliExit).exit : 0);

/**
 * Felles slutt for en skrivende kommando: DRY-RUN uten `--confirm`; feil `--confirm` (eller en påkrevd ekstra bekreftelse) = exit 2; ellers UTFØR. `describe` kan returnere `{ exit }` ulik 0: en plan med feil utføres ikke, og en utført kjøring med feil er exit 3.
 */
async function planThenMaybeExecute<T>(
  ctx: RunCtx,
  confirmWith: string,
  confirm: string | undefined,
  run: (registry: SecretRefRegistry) => Promise<T>,
  describe: (result: T, executed: boolean) => void | CliExit,
  extra?: ExtraConfirmation
): Promise<number> {
  const { io } = ctx;
  let planned: T;
  try {
    ctx.unreadable.reset();
    planned = await run(registryFor(ctx, rollbackPool(ctx.pool), false));
  } catch (err) {
    return refused(io, err);
  }
  const plannedCode = exitOf(describe(planned, false));
  if (plannedCode !== 0) return plannedCode;
  if (confirm === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre, kjør samme kommando med  --confirm ${confirmWith}${extra !== undefined ? ` --${extra.flag} ${extra.value}` : ""}`);
    return 0;
  }
  if (confirm !== confirmWith) {
    io.err(`--confirm må være NØYAKTIG ${confirmWith} - ingenting er skrevet`);
    return 2;
  }
  if (extra !== undefined && extra.given !== extra.value) {
    io.err(`--${extra.flag} må være NØYAKTIG ${extra.value} (ekstra bekreftelse, se advarselen over) - ingenting er skrevet`);
    return 2;
  }
  let done: T;
  try {
    ctx.unreadable.reset();
    done = await run(registryFor(ctx, ctx.pool, true));
  } catch (err) {
    return refused(io, err);
  }
  return exitOf(describe(done, true));
}

async function register(ctx: RunCtx, args: VaultRefsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const environment = f["environment"] as VaultEnvironment;
  let locator: string;
  try {
    locator = buildVaultLocator({ tenant_id: tenant, environment, name: f["name"] as string });
  } catch {
    io.err("hvelvnavnet og tenanten gir ikke en gyldig lokator (orgs/<tenant>/<miljø>/<navn>: tenant a-z, 0-9, _ -; ingen ..) - ingenting er skrevet");
    return 2;
  }
  const input = {
    tenant_id: tenant, environment, purpose: f["purpose"], connector_id: f["connector"] ?? null, credential_ref: f["credential-ref"] ?? null, vault_locator: locator, risk_class: f["risk-class"],
    rotation_max_age_days: f["max-age-days"] === undefined ? null : Number(f["max-age-days"]), allowed_job_classes: (f["job-classes"] as string).split(","),
    last_rotated_at: f["last-rotated"] === undefined ? null : (parseInstant(f["last-rotated"]) as Date).toISOString()
  };
  // WP-SECFIX3 (L4): en connector der transporten leser global konfig (refresh-token, app-nøkkel, base-URL, leverandørkonto) ved siden av credentialen kan ikke ha en per-org-registrering. Avvises FØR databasen (også i dry-run), så et styrt navn
  // aldri blir stående i en tilstand som ser ut som å virke og ikke gjør det. Eksisterende rader røres ikke (`retire`).
  const unsupported = perOrgRegistrationProblem({ connector_id: input.connector_id, credential_ref: input.credential_ref }, ctx.connectorCredentialRefs, ctx.perOrgUnsupported ?? PER_ORG_UNSUPPORTED_CONNECTORS);
  if (unsupported !== null) {
    io.err(`avvist: per_org_unsupported:${unsupported.connector_id}:${unsupported.reason}: ${PER_ORG_UNSUPPORTED_TEXT[unsupported.reason]} (docs/runbooks/WPMC5B_VAULT_V2.md §3) - ingenting er endret`);
    return 3;
  }
  const correlationId = correlation();
  return planThenMaybeExecute(
    ctx, tenant, f["confirm"], (registry) => registry.register(input, actor, correlationId),
    (row, executed) => {
      const rot = rotationOf(row, nowOf(ctx));
      if (!executed) {
        // Planen skrives FØRST etter at reglene har godtatt inndata (en tekst som ligner en verdi gjentas aldri): lokatoren er en PEKER, aldri en verdi.
        io.out("");
        io.out(`Plan (ingenting er skrevet ennå): registrer et ref i ${tenant}, miljø ${environment}, klasse ${input.risk_class}`);
        io.out(`  formål=${input.purpose}  connector=${input.connector_id ?? "-"}  statisk ref=${input.credential_ref ?? "-"}  jobbklasser=${input.allowed_job_classes.join(",")}`);
        io.out(`  lokator=${locator} (hash ${vaultLocatorHash(locator)})  - en PEKER til verdien i hvelvet; selve verdien legger DU inn der (aldri her)`);
        io.out(`  siste rotasjon=${input.last_rotated_at ?? "ukjent (refet står som stale til første rotasjon)"}`);
        if (input.credential_ref !== null) io.out("  MERK: en registrert statisk ref er STYRT fra nå av: den løses kun via per-org-hvelvet (aldri tilbake til den eldre stien) når flagget er på. Verdien må ligge i hvelvet FØR enforce.");
        io.out(`  vurdering: lovlig (ref-id genereres ved utførelse). Rotasjon ved registrering: ${rot.status} (${ageText(rot)}).`);
        return;
      }
      io.out(`Utført: registrert ${row.secret_ref_id} (revisjon vault.ref_registered og hendelse skrevet).`);
      io.out(`  rotasjon: ${rot.status} (${ageText(rot)})`);
    }
  );
}

async function requireRotation(ctx: RunCtx, args: VaultRefsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const trigger = f["trigger"] as RotationTrigger;
  const environment = f["environment"] as VaultEnvironment | undefined;
  const scope = f["ref"] !== undefined ? `refet ${f["ref"]}` : f["connector"] !== undefined ? `alle levende refs for connector ${f["connector"]}` : f["credential-ref"] !== undefined ? `levende refs med statisk ref ${f["credential-ref"]}` : "ALLE levende refs i tenanten";
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): kreve rotasjon (utløser ${trigger}) for ${scope}${environment !== undefined ? ` i miljø ${environment}` : ""} i ${tenant}`);
  io.out("  Effekt: statusen blir rotation_required (revisjon vault.rotation_required, hendelse og signal); refet LØSES IKKE før rotasjonen er fullført (complete-rotation). Allerede rotation_required er en no-op.");
  const correlationId = correlation();
  if (f["ref"] !== undefined) {
    const refId = f["ref"];
    return planThenMaybeExecute(
      ctx, refId, f["confirm"], (registry) => registry.markRotationRequired(tenant, refId, trigger, actor, correlationId),
      (res, executed) => io.out(executed ? (res.changed ? `Utført: ${refId} er rotation_required.` : `Ingen endring: ${refId} var allerede rotation_required.`) : `  vurdering: lovlig (${res.changed ? "endrer status" : "ingen endring: allerede rotation_required"})`)
    );
  }
  const filter = {
    tenant_id: tenant, trigger, ...(f["connector"] !== undefined ? { connector_id: f["connector"] } : {}), ...(f["credential-ref"] !== undefined ? { credential_ref: f["credential-ref"] } : {}), ...(environment !== undefined ? { environment } : {})
  };
  const code = await planThenMaybeExecute(
    ctx, tenant, f["confirm"], (registry) => registry.requireRotationFor(filter, actor, correlationId),
    (res, executed) => {
      // B-L5: en rad som ikke lar seg flytte (allerede avviklet/ulovlig overgang) hoppes over og stopper aldri de andre; en uventet feil på en rad telles som `failed` (og gir exit 3 under) - aldri et stille «alt er gjort».
      const skipped = res.skipped > 0 ? `, ${res.skipped} hoppet over (ikke lovlig å flytte)` : "";
      const failed = res.failed > 0 ? `, ${res.failed} FEILET (kjør kommandoen på nytt; ingen ref er stilt som aktivt av en annen rads feil)` : "";
      io.out(executed
        ? `Utført: ${res.matched} levende refs traff filteret, ${res.changed} endret til rotation_required${skipped}${failed}.`
        : `  vurdering: ${res.matched} levende refs treffer filteret, ${res.changed} ville bli endret til rotation_required${skipped}${failed}.`);
      // N-L1: en rad som ikke lot seg tolke er IKKE med i listen nødbremsen går gjennom: den har ikke nådd alle (sies i klartekst, og exit 3 under; selve kjøringen for de lesbare radene stoppes ikke). Én linje per kommando: i en utført
      // kjøring står den under resultatet, ikke også under planen.
      if (executed || f["confirm"] === undefined) warnBrakeIncomplete(ctx, executed);
      return res.failed > 0 ? { exit: 3 } : undefined;
    }
  );
  return code === 0 && ctx.unreadable.skipped().length > 0 ? 3 : code;
}

async function sweep(ctx: RunCtx, args: VaultRefsCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): kalenderforfall i ${tenant}: vault.rotation_overdue (revisjon) for levende refs som er overdue/stale, høyst én gang per døgn per ref. Endrer aldri en status.`);
  return planThenMaybeExecute(
    ctx, tenant, args.flags["confirm"], (registry) => registry.sweepOverdue(tenant),
    (res, executed) => {
      io.out(executed ? `Utført: ${res.assessed} levende refs vurdert, ${res.reported} meldt, ${res.already_reported} allerede meldt siste døgn.` : `  vurdering: ${res.assessed} levende refs, ${res.reported} ville bli meldt, ${res.already_reported} er allerede meldt siste døgn.`);
      if (executed || args.flags["confirm"] === undefined) warnUnreadable(ctx);
    }
  );
}

/** Operasjoner på ÉN ref (`--confirm` = ref-id): start-/fullfør-/feil-rotasjon, tilbakekall og avvikling. */
async function refOperation(ctx: RunCtx, args: VaultRefsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const refId = f["ref"] as string;
  const row = await registryFor(ctx, ctx.pool, false).get(tenant, refId);
  if (row === null) {
    io.err(`${refId} finnes ikke i ${tenant} - ingenting er endret`);
    return 3;
  }
  const correlationId = correlation();
  const reason = f["reason"] as SecretRefReasonCode | undefined;
  let rotatedAt: Date | null = null;
  if (args.command === "complete-rotation") rotatedAt = parseInstant(f["rotated-at"] as string);
  const plan: Record<string, string> = {
    "start-rotation": "rotasjon starter: refet løses IKKE mens verdien byttes (du bytter verdien i hvelvet; utførelse mot leverandøren er DEFERRED)",
    "complete-rotation": `rotasjonen er ferdig: ny baseline ${f["rotated-at"] ?? ""}; refet løses igjen`,
    "fail-rotation": "rotasjonen mislyktes: kravet står (rotation_required), refet løses ikke",
    revoke: `tilbakekalling (årsak ${reason ?? ""}): refet løses ALDRI igjen, og navnet faller IKKE tilbake til den eldre stien`,
    retire: `avvikling (årsak ${reason ?? ""}): registreringen er slutt, navnet og lokatoren frigis (en statisk ref går tilbake til den eldre stien). Sletter aldri en verdi i hvelvet`
  };
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): ${refId} i ${tenant} (${row.environment}, klasse ${row.risk_class}, status ${row.status}): ${plan[args.command] ?? args.command}`);
  // B-L8: en tilbakekalling i registeret stopper kun løsningen via per-org-hvelvet. Den eldre verdien (og leverandørens nøkkel) er uendret, og kall som leser navnet direkte (webhook-mottak, klasse D-løypa, watchdog m.fl.; runbook §3) styres ikke av registeret.
  if (args.command === "revoke" && row.credential_ref !== null) {
    io.out(`  MERK: dette stopper KUN løsningen via per-org-registeret. Den eldre verdien for navnet ${row.credential_ref} og leverandørens nøkkel er uendret: kall tilbake nøkkelen også (revoke_credential i eierens kontrollsenter for samme navn, og bytt/fjern verdien hos leverandøren/i Infisical).`);
  }
  // B-L7: avvikling av et ref med statisk navn frigir navnet til den eldre stien. Er refet tilbakekalt (mistenkt lekkasje), er den lekkede verdien i bruk igjen etter dette: egen advarsel og en ekstra typet bekreftelse.
  let extra: ExtraConfirmation | undefined;
  if (args.command === "retire" && row.status !== "retired") {
    if (row.credential_ref !== null) {
      extra = { flag: "confirm-name", value: row.credential_ref, given: f["confirm-name"] };
      io.out(`  ADVARSEL: avviklingen FRIGIR navnet ${row.credential_ref}: det går tilbake til den eldre stien (uregistrert, ikke styrt), og den eldre verdien for navnet blir brukt igjen.`);
      if (row.status === "revoked") io.out("  ADVARSEL: refet er TILBAKEKALT (mistenkt lekkasje): etter avvikling er den lekkede legacy-verdien i bruk igjen helt til den er byttet eller fjernet (kall tilbake nøkkelen først).");
      io.out(`  For å utføre kreves ekstra bekreftelse:  --confirm-name ${row.credential_ref}`);
    } else if (f["confirm-name"] !== undefined) {
      io.err("--confirm-name gjelder kun et ref med statisk navn (dette refet har ingen) - ingenting er skrevet");
      return 2;
    } else if (row.status === "revoked") {
      io.out("  MERK: refet er tilbakekalt og har ikke et statisk navn: avviklingen frigir ikke noe til den eldre stien.");
    }
  }
  const run = (registry: SecretRefRegistry) => {
    switch (args.command) {
      case "start-rotation": return registry.startRotation(tenant, refId, actor, correlationId);
      case "complete-rotation": return registry.completeRotation(tenant, refId, rotatedAt as Date, actor, correlationId);
      case "fail-rotation": return registry.failRotation(tenant, refId, actor, correlationId);
      case "revoke": return registry.revoke(tenant, refId, reason as SecretRefReasonCode, actor, correlationId);
      default: return registry.retire(tenant, refId, reason as SecretRefReasonCode, actor, correlationId);
    }
  };
  return planThenMaybeExecute(
    ctx, refId, f["confirm"], run,
    (res, executed) => io.out(executed ? (res.changed ? `Utført: ${refId} er nå ${res.row.status}. Hendelse og revisjon er skrevet.` : `Ingen endring: ${refId} var allerede ${res.row.status}.`) : `  vurdering: lovlig (${res.changed ? `${row.status} -> ${res.row.status}` : `ingen endring: allerede ${res.row.status}`})`),
    extra
  );
}
