// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomBytes } from "node:crypto";
import type pg from "pg";
import {
  CONNECTION_ACCOUNT_LABEL_RE, CONNECTION_ACTOR_RE, CONNECTION_CONNECTOR_ID_RE, CONNECTION_EVENT_REASONS, CONNECTION_MODES, CONNECTION_PERSON_ID_RE, CONNECTION_SCOPES_MAX, CONNECTION_SCOPE_RE, CONNECTION_STATUSES, DataSensitivitySchema,
  MC_CONNECTIONS_ENV, PROVIDER_EVIDENCE_REF_RE, PROVIDER_SLUG_RE, PROVIDER_VERIFICATION_ID_RE, PROVIDER_VERIFICATION_KINDS, PROVIDER_VERIFICATION_RERUN_REASONS, PROVIDER_VERIFICATION_STATUSES, SECRET_REF_ID_RE, VAULT_ENVIRONMENTS,
  connectionsConfigProblems, connectionsMode, isConnectionId, isPersonDataClass, isVaultEnvironment, parseVaultEnvironment,
  type ConnectionAccessDecision, type ConnectionMode, type ConnectionReasonCode, type ConnectionRow, type ConnectionSignalSink, type ConnectionStatus, type ConnectionWarning, type ConnectorCatalog, type ProviderVerificationKind, type ProviderVerificationReasonCode,
  type ProviderVerificationRow, type ProviderVerificationStatus, type VaultEnvironment
} from "@jarvis/contracts";
import {
  ConnectionRegistry, ConnectionRegistryError, ConnectionSweeper, PgConnectionReader, ProviderVerificationError, ProviderVerificationService, decideFromRegistryRead, readRegistryForCall, redactForLog,
  type ConnectionChange, type ConnectionInvalidReport, type OrgWideRowOutcome, type ProviderVerificationInvalidReport, type SweepOutcome
} from "@jarvis/core";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC6a (HF3 MC-6 del a, K8): EIER-CLI for tilkoblingsregisteret (`service_connections`) og provider-verifiseringene (`provider_verifications`) - KUN metadata: INGEN kommando leser, skriver eller viser en hemmelighetsverdi, og INGEN kommando kaller en leverandør (en verifisering er et
 * REGISTRERT resultat). Skilt fra prosess-inngangen (`connections-main.ts`) så den kan testes uten å starte en prosess. Samme autoritet som `vault-refs`/`org-admin`/`device-trust` (D-131): en EKSPLISITT eier-handling på eierens egen maskin med ADMIN-databasetilgang (`migrate`-tjenesten); ingenting
 * kjører automatisk, ingen rute, ingen ny credential. Runtime-rollen (api/worker) har KUN lesing av registeret, så en kompromittert runtime kan hverken registrere, suspendere eller gjenopprette en tilkobling.
 *
 * Kommandoer (første argument):
 *   status            [--tenant <id>]                                          flaggets modus (JARVIS_MC_CONNECTIONS) og konfigurasjonskontroll; med --tenant: tellinger per status, modus og miljø og provider-verifiseringene (skriver aldri)
 *   list              --tenant <id> [--environment <env>] [--status <s>] [--connector <id>] [--mode <modus>]   les: tilkoblingene (aldri en verdi, aldri tekst utover det du selv registrerte)
 *   show              --tenant <id> --connection <conn_id>                     les: én tilkobling med hendelser, provider-verifisering og hva gatewayen avgjør NÅ (klasse A og B)
 *   register          --tenant <id> --environment <env> --mode <modus> --connector <id> --label <label> --data-class <klasse> [--scopes <a,b>] [--secret-ref <sref_id>] [--person <id>] [--confirm <tenant>]
 *   link              --tenant <id> --connection <id> --secret-ref <sref_id> [--confirm <conn>]                   knytt (eller bytt) secret_ref (MC5b; aldri fjernet)
 *   verify            --tenant <id> --connection <id> --outcome verified|failed [--expires <ISO>] [--confirm <conn>]    REGISTRER resultatet av en kontroll (ingen leverandørkall gjøres her)
 *   activate          --tenant <id> --connection <id> [--allow-unverified] [--confirm <conn>]                     pending -> active (krever verifisert og secret_ref; --allow-unverified er eierens uttrykkelige valg, D-41)
 *   suspend | resume | revoke | retire   --tenant <id> --connection <id> --reason <kode> [--confirm <conn>]       statusendringer; en begrensende endring utløper ventende bekreftelser og telles mot berørte jobber
 *   suspend-all | revoke-all             --tenant <id> --reason <kode> [--environment <env>] [--connector <id>] [--mode <modus>] [--confirm <tenant>]   NØDBREMS for hele organisasjonen (offboarding, lekkasje)
 *   sweep             (--tenant <id> | --all) [--limit <n>] [--confirm <tenant|all>]      periodisk gjennomgang: strammer inn (delegerte etter medlem/organisasjon), speiler rotasjon/verifisering som degraded (en måling), utløper provider-verifiseringer
 *   provider-list     --tenant <id> [--provider <slug>]                          les: provider-verifiseringene (juridisk og teknisk) med status
 *   provider-seed     --tenant <id> --providers <a,b> [--confirm <tenant>]       start verifiseringen for providere (idempotent): én juridisk og én teknisk rad hver, not_started
 *   provider-set      --tenant <id> --verification <pver_id> --to pending|passed|failed|waived [--evidence <ref>] [--expires <ISO>] [--confirm <pver_id>]   registrer utfallet (evidens er en ugjennomsiktig referanse; waived = ditt uttrykkelige fritak)
 *   provider-rerun    --tenant <id> --provider <slug> --reason <kode> [--kind legal|technical] [--confirm <tenant>]    re-kjøring ved endring av provider, region, datakasse eller vilkår (sperrer igjen til godkjent)
 *
 * Rader som IKKE lar seg tolke: en rad der en tid ikke er en tid klienten kan lese (kun etter at databasevaktene er omgått) hoppes over av lister og sveip og er IKKE med i resultatet. Hver kommando som leser via listen skriver da en ADVARSEL med antallet og id-ene (aldri en verdi), og nødbrems og sveip
 * gir exit 3 (de har IKKE nådd alle). Se runbooken, «Rad som ikke lar seg tolke».
 *
 * Sikkerhet: ALLE skrivende kommandoer er en DRY-RUN uten `--confirm` (selve operasjonen kjøres i en transaksjon som RULLES TILBAKE etter `SET CONSTRAINTS ALL IMMEDIATE`, så regler og databasevakter er de faktiske; ingenting blir værende, ingen revisjon, ingen signal). Planen skrives FØRST etter at dry-run er godkjent av
 * reglene (en avvist verdi gjengis aldri). `--confirm` må være NØYAKTIG det kommandoen oppgir (tilkoblings-/verifiserings-id for operasjoner på én rad, ellers tenant-id; `sweep --all`: `all`): typet bekreftelse. Ukjente flagg og duplikater avvises. All utskrift går gjennom `terminalSafe`
 * (styre- og retningstegn vises som `\u{hex}`). En tilbakekalling stopper kall UMIDDELBART (gatewayen leser registeret ved hvert kall); cacher i api/worker invalideres av hendelseskøen (pollintervall), og CLI-prosessen har selv ingen cacher.
 */
export interface ConnectionsCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface ConnectionsCliContext {
  /** Den konfigurerte eieren (aktøren i hendelser og revisjon). */
  owner: { owner_person_id: string };
  /** ADMIN-pool (kun `migrate`): runtime-rollen har ingen skriverett til registeret. */
  pool: pg.Pool;
  /** Miljøet CLI-prosessen ser (til `status`). */
  env: Readonly<Record<string, string | undefined>>;
  io: ConnectionsCliIo;
  /** Connector-katalogen (kjent connector, kategori, verktøy-id-er til utløp av bekreftelser). */
  catalog: ConnectorCatalog;
  now?: () => Date;
  signals?: ConnectionSignalSink;
}

export class ConnectionsCliUsageError extends Error {}

function guardedIo(io: ConnectionsCliIo): ConnectionsCliIo {
  return { out: (line) => io.out(terminalSafe(line)), err: (line) => io.err(terminalSafe(line)) };
}

interface Spec {
  /** Flagg med verdi. */
  flags: readonly string[];
  /** Flagg uten verdi (`--all`, `--allow-unverified`). */
  bool?: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: [] },
  list: { flags: ["tenant", "environment", "status", "connector", "mode"], required: ["tenant"] },
  show: { flags: ["tenant", "connection"], required: ["tenant", "connection"] },
  register: { flags: ["tenant", "environment", "mode", "connector", "label", "data-class", "scopes", "secret-ref", "person", "confirm"], required: ["tenant", "environment", "mode", "connector", "label", "data-class"] },
  link: { flags: ["tenant", "connection", "secret-ref", "confirm"], required: ["tenant", "connection", "secret-ref"] },
  verify: { flags: ["tenant", "connection", "outcome", "expires", "confirm"], required: ["tenant", "connection", "outcome"] },
  activate: { flags: ["tenant", "connection", "confirm"], bool: ["allow-unverified"], required: ["tenant", "connection"] },
  suspend: { flags: ["tenant", "connection", "reason", "confirm"], required: ["tenant", "connection", "reason"] },
  resume: { flags: ["tenant", "connection", "reason", "confirm"], required: ["tenant", "connection", "reason"] },
  revoke: { flags: ["tenant", "connection", "reason", "confirm"], required: ["tenant", "connection", "reason"] },
  retire: { flags: ["tenant", "connection", "reason", "confirm"], required: ["tenant", "connection", "reason"] },
  "suspend-all": { flags: ["tenant", "reason", "environment", "connector", "mode", "confirm"], required: ["tenant", "reason"] },
  "revoke-all": { flags: ["tenant", "reason", "environment", "connector", "mode", "confirm"], required: ["tenant", "reason"] },
  sweep: { flags: ["tenant", "limit", "confirm"], bool: ["all"], required: [] },
  "provider-list": { flags: ["tenant", "provider"], required: ["tenant"] },
  "provider-seed": { flags: ["tenant", "providers", "confirm"], required: ["tenant", "providers"] },
  "provider-set": { flags: ["tenant", "verification", "to", "evidence", "expires", "confirm"], required: ["tenant", "verification", "to"] },
  "provider-rerun": { flags: ["tenant", "provider", "reason", "kind", "confirm"], required: ["tenant", "provider", "reason"] }
};

export const CONNECTIONS_COMMANDS: readonly string[] = Object.freeze(Object.keys(SPECS));

/** Hvilke årsaker hver statusendring tillater (samme lukkede liste som kontrakten og databasen). */
const REASONS_FOR: Readonly<Record<string, readonly string[]>> = {
  suspend: CONNECTION_EVENT_REASONS.suspended, resume: CONNECTION_EVENT_REASONS.resumed, revoke: CONNECTION_EVENT_REASONS.revoked, retire: CONNECTION_EVENT_REASONS.retired,
  "suspend-all": CONNECTION_EVENT_REASONS.suspended, "revoke-all": CONNECTION_EVENT_REASONS.revoked
};
const PROVIDER_TARGETS: readonly string[] = ["pending", "passed", "failed", "waived"];

export interface ConnectionsCliArgs {
  command: string;
  flags: Record<string, string>;
  bools: ReadonlySet<string>;
}

/** En dato i ISO-form: `YYYY-MM-DD` (00:00 UTC) eller `YYYY-MM-DDTHH:MM[:SS[.fff]]Z|+HH:MM`. Alt annet avvises. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
function parseInstant(raw: string): Date | null {
  if (!ISO_INSTANT.test(raw)) return null;
  const ms = Date.parse(raw.length === 10 ? `${raw}T00:00:00.000Z` : raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function parseConnectionsCliArgs(argv: readonly string[]): ConnectionsCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new ConnectionsCliUsageError(`kommando mangler (${CONNECTIONS_COMMANDS.join(", ")})`);
  const spec = Object.hasOwn(SPECS, command) ? SPECS[command] : undefined;
  if (spec === undefined) throw new ConnectionsCliUsageError(`ukjent kommando (${CONNECTIONS_COMMANDS.join(", ")})`);
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new ConnectionsCliUsageError("uventet argument (flagg starter med --)");
    const key = token.slice(2);
    if (spec.bool?.includes(key) === true) {
      if (bools.has(key)) throw new ConnectionsCliUsageError(`--${key} er oppgitt flere ganger`);
      bools.add(key);
      continue;
    }
    // Et ukjent flagg gjengis ikke (det kan være innlimt tekst): kun listen over gyldige.
    if (!spec.flags.includes(key)) throw new ConnectionsCliUsageError(`ukjent flagg for ${command} (gyldige: ${[...spec.flags, ...(spec.bool ?? [])].map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new ConnectionsCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new ConnectionsCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new ConnectionsCliUsageError(`--${key} er påkrevd for ${command}`);
  }
  // Verdier: strenge mønstre (feil verdi avvises FØR databasen; verdien gjentas aldri i meldingen).
  const bad = (key: string, why: string): never => {
    throw new ConnectionsCliUsageError(`--${key} ${why}`);
  };
  if (flags["tenant"] !== undefined && flags["tenant"].trim() === "") bad("tenant", "må være en ikke-tom id");
  if (flags["connection"] !== undefined && !isConnectionId(flags["connection"])) bad("connection", "må være en tilkoblings-id (conn_ og 26 tegn)");
  if (flags["environment"] !== undefined && !isVaultEnvironment(flags["environment"])) bad("environment", `må være ${VAULT_ENVIRONMENTS.join(", ")}`);
  if (flags["status"] !== undefined && !(CONNECTION_STATUSES as readonly string[]).includes(flags["status"])) bad("status", `må være ${CONNECTION_STATUSES.join(", ")}`);
  if (flags["mode"] !== undefined && !(CONNECTION_MODES as readonly string[]).includes(flags["mode"])) bad("mode", `må være ${CONNECTION_MODES.join(", ")}`);
  if (flags["connector"] !== undefined && !CONNECTION_CONNECTOR_ID_RE.test(flags["connector"])) bad("connector", "må være en connector-id (a-z, 0-9, _; 2-40 tegn)");
  if (flags["label"] !== undefined && !CONNECTION_ACCOUNT_LABEL_RE.test(flags["label"])) bad("label", "må være en kort etikett (a-z, 0-9, _ -; 2-40 tegn, starter med bokstav) - aldri en verdi, et telefonnummer eller en e-postadresse");
  if (flags["data-class"] !== undefined && !DataSensitivitySchema.safeParse(flags["data-class"]).success) bad("data-class", `må være en av ${DataSensitivitySchema.options.join(", ")}`);
  if (flags["secret-ref"] !== undefined && !SECRET_REF_ID_RE.test(flags["secret-ref"])) bad("secret-ref", "må være en secret_ref-id (sref_ og 26 tegn)");
  if (flags["person"] !== undefined && !CONNECTION_PERSON_ID_RE.test(flags["person"])) bad("person", "må være en person-id (bokstaver, siffer, _ . : -)");
  if (flags["scopes"] !== undefined) {
    const list = flags["scopes"].split(",");
    if (list.length > CONNECTION_SCOPES_MAX || list.some((s) => !CONNECTION_SCOPE_RE.test(s)) || new Set(list).size !== list.length) bad("scopes", `må være en liste uten duplikater av omfangsnavn (høyst ${CONNECTION_SCOPES_MAX}; a-z, 0-9, . : / _ -)`);
  }
  if (flags["outcome"] !== undefined && flags["outcome"] !== "verified" && flags["outcome"] !== "failed") bad("outcome", "må være verified eller failed");
  if (flags["expires"] !== undefined) {
    if (parseInstant(flags["expires"]) === null) bad("expires", "må være en ISO-dato (ÅÅÅÅ-MM-DD eller ÅÅÅÅ-MM-DDTTT:MM:SSZ)");
    if (command === "verify" && flags["outcome"] === "failed") throw new ConnectionsCliUsageError("--expires kan ikke brukes med --outcome failed");
  }
  if (flags["limit"] !== undefined && !/^[1-9]\d{0,3}$/.test(flags["limit"])) bad("limit", "må være et helt tall 1-9999");
  if (flags["provider"] !== undefined && !PROVIDER_SLUG_RE.test(flags["provider"])) bad("provider", "må være en provider-slug (a-z, 0-9, _; 2-40 tegn)");
  if (flags["providers"] !== undefined) {
    const list = flags["providers"].split(",");
    if (list.some((p) => !PROVIDER_SLUG_RE.test(p)) || new Set(list).size !== list.length) bad("providers", "må være en liste uten duplikater av provider-slugs (a-z, 0-9, _; 2-40 tegn)");
  }
  if (flags["verification"] !== undefined && !PROVIDER_VERIFICATION_ID_RE.test(flags["verification"])) bad("verification", "må være en verifiserings-id (pver_ og 26 tegn)");
  if (flags["to"] !== undefined && !PROVIDER_TARGETS.includes(flags["to"])) bad("to", `må være ${PROVIDER_TARGETS.join(", ")}`);
  if (flags["evidence"] !== undefined && !PROVIDER_EVIDENCE_REF_RE.test(flags["evidence"])) bad("evidence", "må være en ugjennomsiktig referanse (id til et dokument eller en sak; aldri innholdet)");
  if (flags["kind"] !== undefined && !(PROVIDER_VERIFICATION_KINDS as readonly string[]).includes(flags["kind"])) bad("kind", `må være ${PROVIDER_VERIFICATION_KINDS.join(", ")}`);
  const reasons = REASONS_FOR[command];
  if (reasons !== undefined && !reasons.includes(flags["reason"] as string)) throw new ConnectionsCliUsageError(`--reason må være ${reasons.join(", ")}`);
  if (command === "provider-rerun" && !(PROVIDER_VERIFICATION_RERUN_REASONS as readonly string[]).includes(flags["reason"] as string)) throw new ConnectionsCliUsageError(`--reason må være ${PROVIDER_VERIFICATION_RERUN_REASONS.join(", ")}`);
  if (command === "register") {
    if (flags["mode"] === "delegated_user" && flags["person"] === undefined) throw new ConnectionsCliUsageError("--person er påkrevd for --mode delegated_user (tilkoblingen tilhører NØYAKTIG én person)");
    if (flags["mode"] !== "delegated_user" && flags["person"] !== undefined) throw new ConnectionsCliUsageError("--person kan kun brukes med --mode delegated_user");
  }
  if (command === "provider-set") {
    const to = flags["to"] as string;
    if ((to === "passed" || to === "waived") && flags["evidence"] === undefined) throw new ConnectionsCliUsageError(`--evidence er påkrevd for --to ${to} (en ugjennomsiktig referanse til dokumentet eller beslutningen)`);
    if (flags["expires"] !== undefined && to !== "passed" && to !== "waived") throw new ConnectionsCliUsageError("--expires gjelder kun --to passed eller waived");
  }
  if (command === "sweep" && bools.has("all") === (flags["tenant"] !== undefined)) throw new ConnectionsCliUsageError("oppgi NØYAKTIG ett omfang: --tenant <id> eller --all");
  return { command, flags, bools };
}

const iso = (d: string | null): string => d ?? "-";

/**
 * Dry-run: operasjonen kjøres på den ekte databasen i en transaksjon som RULLES TILBAKE (COMMIT blir ROLLBACK): regler og databasevakter er de faktiske, ingenting blir værende. FØR tilbakerullingen kjøres `SET CONSTRAINTS ALL IMMEDIATE`, så de UTSATTE constraint-triggerne (hendelseskravet:
 * «endring uten hendelse») evalueres nå og en brutt regel gir samme avvisning som en ekte kjøring (exit 3). `query` (enkeltspørringer som tenantkatalogen i `sweep --all`) går uendret til den ekte poolen: det er kun lesing.
 */
export function rollbackPool(pool: pg.Pool): pg.Pool {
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
    },
    query: (text: unknown, values?: unknown) => pool.query(text as never, values as never)
  } as unknown as pg.Pool;
}

const CODE_TEXT: Readonly<Record<string, string>> = {
  input_invalid: "inndata avvist av reglene", value_like: "teksten ligner en verdi (en hemmelighet hører aldri hjemme her; bruk en kort etikett)", actor_invalid: "aktøren er ugyldig", correlation_invalid: "korrelasjonen er ugyldig",
  reason_invalid: "årsaken er ikke tillatt for denne handlingen", tenant_not_found: "tenanten finnes ikke", connection_not_found: "tilkoblingen finnes ikke i denne tenanten", verification_not_found: "verifiseringen finnes ikke i denne tenanten",
  transition_illegal: "statusovergangen er ikke lovlig fra den nåværende statusen", connector_unknown: "connectoren finnes ikke i connector-registeret", connector_mode_mismatch: "modusen passer ikke til connectorens kategori (finans-connectorer er alltid restricted_finance)",
  secret_ref_not_found: "secret_ref finnes ikke i denne tenanten", secret_ref_not_live: "secret_ref er tilbakekalt eller avviklet", secret_ref_mismatch: "secret_ref hører til et annet miljø eller en annen connector",
  secret_ref_required: "aktivering krever et secret_ref (knytt det med link)", not_verified: "tilkoblingen er ikke verifisert (registrer et resultat med verify, eller aktiver med --allow-unverified)", member_unusable: "personens medlemskap er ikke brukbart",
  org_not_active: "organisasjonen er ikke aktiv", expiry_invalid: "fristen må ligge i fremtiden og høyst ti år frem", row_invalid: "raden lar seg ikke tolke (reparer den i databasen)", conflict: "en levende tilkobling med samme etikett (eller samme person) finnes allerede",
  evidence_required: "godkjent/fritatt krever en evidensreferanse"
};

function refused(io: ConnectionsCliIo, err: unknown): number {
  if (err instanceof ConnectionRegistryError || err instanceof ProviderVerificationError) {
    io.err(`avvist: ${err.code}${err.problems.length > 0 ? ` (${err.problems.join(", ")})` : ""}: ${CODE_TEXT[err.code] ?? "avvist"} - ingenting er endret`);
    return 3;
  }
  // En enkeltrad som ikke lar seg tolke (en rad rørt utenom tjenesten): fast kode, aldri en gjengivelse av raden.
  if (err instanceof Error && (err.message === "connection_row_invalid" || err.message === "provider_verification_row_invalid")) {
    io.err(`avvist: row_invalid: ${CODE_TEXT["row_invalid"]} - ingenting er endret`);
    return 3;
  }
  // En databasefeil kan bære verdier (en rad, en melding): skann FØRST, kutt etterpå (aldri en rå kutting av feilteksten).
  io.err(`avvist: ${redactForLog(err instanceof Error ? err.message : String(err), 300)} - ingenting er endret`);
  return 3;
}

/** Rader som IKKE lot seg tolke: samles under en kommando (kun id eller «-», art og kolonnenavn fra en lukket liste; aldri en verdi). */
class UnreadableRows {
  private reports: ConnectionInvalidReport[] = [];
  private providerIds: Array<string | null> = [];

  readonly sink = (report: ConnectionInvalidReport): void => {
    this.reports.push(report);
  };

  readonly providerSink = (report: ProviderVerificationInvalidReport): void => {
    this.providerIds.push(report.verification_id);
  };

  /** Nullstilles FØR hver kjøring (plan og utført kjøring leser hver sin liste: samme rad telles aldri to ganger). */
  reset(): void {
    this.reports = [];
    this.providerIds = [];
  }

  skipped(): string[] {
    return this.reports.filter((r) => r.kind === "row_invalid").map((r) => r.connection_id ?? "-");
  }

  skippedProviders(): string[] {
    return this.providerIds.map((id) => id ?? "-");
  }

  any(): boolean {
    return this.skipped().length > 0 || this.providerIds.length > 0;
  }
}

interface RunCtx extends ConnectionsCliContext {
  readonly unreadable: UnreadableRows;
}

const UNREADABLE_SHOWN = 5;
const unreadableIds = (ids: readonly string[]): string => `${ids.slice(0, UNREADABLE_SHOWN).join(", ")}${ids.length > UNREADABLE_SHOWN ? ` og ${ids.length - UNREADABLE_SHOWN} til` : ""}`;
const UNREADABLE_HELP = "docs/runbooks/WPMC6A_CONNECTIONS.md, «Rad som ikke lar seg tolke»";

function warnUnreadable(ctx: RunCtx): void {
  const ids = ctx.unreadable.skipped();
  if (ids.length > 0) {
    ctx.io.out(`  ADVARSEL: tilkoblingsrader som IKKE lot seg tolke og IKKE er med i dette resultatet: ${ids.length} (id: ${unreadableIds(ids)}). De kan ikke endres via dette verktøyet; eieren må reparere dem i databasen (${UNREADABLE_HELP}).`);
  }
  const providerIds = ctx.unreadable.skippedProviders();
  if (providerIds.length > 0) {
    ctx.io.out(`  ADVARSEL: provider-verifiseringsrader som IKKE lot seg tolke og IKKE er med i dette resultatet: ${providerIds.length} (id: ${unreadableIds(providerIds)}). De SPERRER provideren (fail closed) til eieren har reparert dem i databasen (${UNREADABLE_HELP}).`);
  }
}

/** Nødbrems og sveip: en rad som ikke lot seg tolke er IKKE nådd av kjøringen (exit 3 settes av kalleren). */
function warnIncomplete(ctx: RunCtx, executed: boolean): void {
  const ids = ctx.unreadable.skipped();
  const providerIds = ctx.unreadable.skippedProviders();
  if (ids.length === 0 && providerIds.length === 0) return;
  const parts = [ids.length > 0 ? `tilkoblingsrader: ${ids.length} (id: ${unreadableIds(ids)})` : null, providerIds.length > 0 ? `provider-verifiseringsrader: ${providerIds.length} (id: ${unreadableIds(providerIds)})` : null].filter((x) => x !== null);
  ctx.io.out(`  KJØRINGEN HAR IKKE NÅDD ALLE: rader som IKKE lot seg tolke og IKKE er med i ${executed ? "kjøringen" : "planen"}: ${parts.join("; ")}. De er ikke endret (exit 3); reparer dem i databasen (${UNREADABLE_HELP}) og kjør kommandoen på nytt.`);
}

interface Services {
  readonly registry: ConnectionRegistry;
  readonly providers: ProviderVerificationService;
  readonly sweeper: ConnectionSweeper;
}

function servicesFor(ctx: RunCtx, pool: pg.Pool, withSignals: boolean, limit?: number): Services {
  const now = ctx.now !== undefined ? { now: ctx.now } : {};
  const signals = withSignals && ctx.signals !== undefined ? { signals: ctx.signals } : {};
  const registry = new ConnectionRegistry(pool, { catalog: ctx.catalog, ...signals, ...now, onInvalid: ctx.unreadable.sink });
  const providers = new ProviderVerificationService(pool, { ...now, onInvalid: ctx.unreadable.providerSink });
  const sweeper = new ConnectionSweeper(pool, registry, providers, { ...now, ...signals, onInvalid: ctx.unreadable.sink, ...(limit !== undefined ? { limit } : {}) });
  return { registry, providers, sweeper };
}
const nowOf = (ctx: ConnectionsCliContext): Date => (ctx.now ?? (() => new Date()))();
const correlation = (): string => `cli_${randomBytes(6).toString("hex")}`;

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen (eller kjøringen nådde ikke alle). */
export async function runConnectionsCli(argv: readonly string[], rawCtx: ConnectionsCliContext): Promise<number> {
  const ctx: RunCtx = { ...rawCtx, io: guardedIo(rawCtx.io), unreadable: new UnreadableRows() };
  const { io } = ctx;
  let args: ConnectionsCliArgs;
  try {
    args = parseConnectionsCliArgs(argv);
  } catch (err) {
    if (!(err instanceof ConnectionsCliUsageError)) throw err;
    io.err(err.message);
    io.err(`bruk: connections-main.ts <${CONNECTIONS_COMMANDS.join("|")}> --tenant <id> ... (dry-run uten --confirm; se docs/runbooks/WPMC6A_CONNECTIONS.md)`);
    return 2;
  }
  const actor = `person:${ctx.owner.owner_person_id}`;
  if (!CONNECTION_ACTOR_RE.test(actor)) {
    io.err("eier-id-en kan ikke brukes som aktør i registeret (tillatte tegn: bokstaver, siffer, _ . : -) - ingenting er endret");
    return 2;
  }
  try {
    switch (args.command) {
      case "status": return await status(ctx, args);
      case "list": return await list(ctx, args);
      case "show": return await show(ctx, args);
      case "register": return await register(ctx, args, actor);
      case "link": return await link(ctx, args, actor);
      case "verify": return await verify(ctx, args, actor);
      case "activate": return await activate(ctx, args, actor);
      case "suspend-all":
      case "revoke-all": return await orgWide(ctx, args, actor);
      case "sweep": return await sweep(ctx, args);
      case "provider-list": return await providerList(ctx, args);
      case "provider-seed": return await providerSeed(ctx, args, actor);
      case "provider-set": return await providerSet(ctx, args, actor);
      case "provider-rerun": return await providerRerun(ctx, args, actor);
      default: return await statusChange(ctx, args, actor);
    }
  } catch (err) {
    return refused(io, err);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- lesing

const countText = (m: Map<string, number>, order: readonly string[]): string => (m.size === 0 ? "ingen" : order.filter((k) => m.has(k)).map((k) => `${k}=${m.get(k)}`).join(", "));

async function status(ctx: RunCtx, args: ConnectionsCliArgs): Promise<number> {
  const { io, env } = ctx;
  const mode = connectionsMode(env);
  const problems = connectionsConfigProblems(env);
  const environment = parseVaultEnvironment(env["JARVIS_ENV"]);
  io.out("");
  io.out("Tilkoblingsregister (WP-MC6a): org-scopet frys/revoke, delegerte tilkoblinger og provider-verifisering");
  io.out(`  flagg ${MC_CONNECTIONS_ENV} (sett fra migrate-tjenesten; api og worker har sin egen): ${problems.includes("connections_mode_invalid") ? "UGYLDIG verdi (api og worker nekter å starte)" : mode}`);
  io.out(`  prosessmiljø (JARVIS_ENV): ${environment ?? "ikke satt eller ukjent (dev, staging, prod, recovery)"}`);
  io.out(`  konfigurasjonsproblemer: ${problems.length === 0 ? "ingen" : problems.join(", ")}`);
  io.out(mode === "off"
    ? "  AV: porten og pollerne kjører ikke; registeret kan likevel vedlikeholdes (rollback = flagget off + restart; registeret blir liggende)."
    : mode === "observe" ? "  observe: porten beregner og reviderer connection.would_deny, men kallet går alltid den eldre stien; pollerne invaliderer cacher ved en tilbakekalling du gjør her."
      : "  enforce: et kall som treffer en REGISTRERT tilkobling som ikke er tilgjengelig nektes (connection_unavailable); uregistrerte tilkoblinger er den eldre stien UENDRET.");
  const tenant = args.flags["tenant"];
  if (tenant === undefined) {
    io.out("  oppgi --tenant <id> for tellinger.");
    io.out("");
    return 0;
  }
  const { registry, providers } = servicesFor(ctx, ctx.pool, false);
  ctx.unreadable.reset();
  const rows = await registry.list(tenant);
  const byStatus = new Map<string, number>();
  const byMode = new Map<string, number>();
  const byEnv = new Map<string, number>();
  for (const r of rows) {
    byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
    byMode.set(r.mode, (byMode.get(r.mode) ?? 0) + 1);
    byEnv.set(r.environment, (byEnv.get(r.environment) ?? 0) + 1);
  }
  io.out(`  tilkoblinger i ${tenant}: ${rows.length}`);
  io.out(`    per status: ${countText(byStatus, CONNECTION_STATUSES)}`);
  io.out(`    per modus: ${countText(byMode, CONNECTION_MODES)}`);
  io.out(`    per miljø: ${countText(byEnv, VAULT_ENVIRONMENTS)}`);
  const verifications = await providers.list(tenant);
  const byVerification = new Map<string, number>();
  for (const v of verifications) byVerification.set(v.status, (byVerification.get(v.status) ?? 0) + 1);
  io.out(`    provider-verifiseringer: ${verifications.length} (${countText(byVerification, PROVIDER_VERIFICATION_STATUSES)})`);
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

const LIST_MAX = 200;

async function list(ctx: RunCtx, args: ConnectionsCliArgs): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  ctx.unreadable.reset();
  const rows = await servicesFor(ctx, ctx.pool, false).registry.list(tenant, {
    ...(f["environment"] !== undefined ? { environment: f["environment"] as VaultEnvironment } : {}), ...(f["status"] !== undefined ? { statuses: [f["status"] as ConnectionStatus] } : {}),
    ...(f["connector"] !== undefined ? { connector_id: f["connector"] } : {}), ...(f["mode"] !== undefined ? { mode: f["mode"] as ConnectionMode } : {})
  });
  io.out("");
  io.out(`Tilkoblinger i ${tenant} (${Math.min(rows.length, LIST_MAX)}${rows.length > LIST_MAX ? "+" : ""}):`);
  for (const r of rows.slice(0, LIST_MAX)) {
    io.out(`  ${r.connection_id}  ${r.environment}  ${r.mode}  ${r.connector_id}  etikett=${r.account_label}  ${r.status}  verifisering=${r.verification_status}${r.verification_expires_at !== null ? ` (til ${r.verification_expires_at})` : ""}  datakasse=${r.data_class}${r.delegated_person_id !== null ? `  person=${r.delegated_person_id}` : ""}  secret_ref=${r.secret_ref_id ?? "-"}`);
  }
  if (rows.length === 0) io.out("  ingen");
  if (rows.length > LIST_MAX) io.out(`  ... flere enn ${LIST_MAX}: bruk --environment, --status, --connector eller --mode for å avgrense`);
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

/**
 * Hva gatewayen avgjør for connectoren i omfanget (tenant, miljø, connector) - ALLE radene, ikke bare den ene (fiks-runde 1, F2): de leses med SAMME leser og SAMME regler som porten (deny-wins: en tilbakekalt eller suspendert rad stopper connectoren selv om denne raden er aktiv).
 * `after` er raden slik den ville bli etter en planlagt endring (forhåndsvisning); resten leses som den er.
 */
interface AccessOutlook {
  readonly a: ConnectionAccessDecision;
  readonly b: ConnectionAccessDecision;
  /** De ANDRE radene gatewayen ser for connectoren for personen utfallet gjelder (id og status; aldri en verdi). For en ikke-delegert rad er det en person uten egne delegerte rader: kun de ikke-delegerte radene. */
  readonly siblings: ReadonlyArray<{ readonly connection_id: string; readonly status: ConnectionStatus }>;
  /**
   * Delegerte rader for PERSONER for samme connector i omfanget (fiksrunde 2, F4), kun når raden som vises ikke selv er delegert (en delegert rad avgjøres for sin egen person, og andre personers rader berøres ikke). De er ikke søsken i utfallet over (gatewayen leser en delegert rad kun
   * for personen selv), men en stoppet organisasjonsrad stopper dem også. Avviklede rader (endestasjon) er ikke med. Id, status og person; aldri en verdi.
   */
  readonly delegated: ReadonlyArray<{ readonly connection_id: string; readonly status: ConnectionStatus; readonly person_id: string }>;
  /** Rader for connectoren som ikke lot seg tolke: utilgjengelige for gatewayen (fail closed). */
  readonly invalid: number;
}

async function accessOutlook(ctx: RunCtx, row: ConnectionRow, after?: ConnectionRow): Promise<AccessOutlook> {
  const subject = after ?? row;
  // En delegert rad avgjøres for personen den tilhører; ellers en person uten egne delegerte rader (kun organisasjonens rader gjelder).
  const person = subject.delegated_person_id ?? "preview";
  const read = await readRegistryForCall(new PgConnectionReader(ctx.pool), {
    tenant_id: subject.tenant_id, environment: subject.environment, connector_ids: [subject.connector_id], person_id: person, ...(after !== undefined ? { override: after } : {})
  });
  // Alle radene for (tenant, miljø, connector) leses ÉN gang (registeret, ikke porten): grunnlaget for de skjulte tilbakekalte radene og for de delegerte radene under.
  const scoped = await new ConnectionRegistry(ctx.pool, { catalog: ctx.catalog }).list(subject.tenant_id, { environment: subject.environment, connector_id: subject.connector_id });
  // Porten leser kun den SIST endrede tilbakekalte raden: eldre tilbakekalte rader for samme connector stopper den likevel når den synlige avvikles. Forhåndsvisningen tar dem med så en «etter endringen» ikke lover mer enn gatewayen ville gi.
  const seen = new Set(read.candidates.map((c) => c.row.connection_id));
  const hidden = scoped.filter((r) => r.status === "revoked" && !seen.has(r.connection_id) && r.connection_id !== subject.connection_id && (r.mode !== "delegated_user" || r.delegated_person_id === person));
  // En ikke-delegert rad avgjøres for en person UTEN delegerte rader, så personers delegerte rader for samme connector er ikke søsken over. De listes for seg (fiksrunde 2, F4; delta B LOW-3) så forhåndsvisningen ikke later som de ikke finnes: en stoppet organisasjonsrad stopper dem også (deny-wins).
  const delegated = subject.mode === "delegated_user" ? [] : scoped
    .filter((r) => r.mode === "delegated_user" && r.status !== "retired")
    .map((r) => ({ connection_id: r.connection_id, status: r.status, person_id: r.delegated_person_id ?? "-" }));
  const full = { ...read, candidates: [...read.candidates, ...hidden.map((r) => ({ row: r, facts: null }))] };
  const now = nowOf(ctx);
  return {
    a: decideFromRegistryRead(full, { action_class: "A", person_id: person, now }),
    b: decideFromRegistryRead(full, { action_class: "B", person_id: person, now }),
    siblings: full.candidates.filter((c) => c.row.connection_id !== subject.connection_id).map((c) => ({ connection_id: c.row.connection_id, status: c.row.status })),
    delegated,
    invalid: read.invalid
  };
}

const decisionText = (d: ConnectionAccessDecision): string => (d.kind === "deny" ? `NEKTET (${d.code})` : d.kind === "legacy" ? "tillatt (uregistrert: den eldre stien)" : "tillatt");
const SIBLINGS_SHOWN = 10;
const siblingText = (siblings: AccessOutlook["siblings"]): string =>
  `${siblings.slice(0, SIBLINGS_SHOWN).map((s) => `${s.connection_id} (${s.status})`).join(", ")}${siblings.length > SIBLINGS_SHOWN ? ` og ${siblings.length - SIBLINGS_SHOWN} til` : ""}`;
/** Id, status og person per delegert rad (høyst `SIBLINGS_SHOWN`, så «og N til»). All utskrift går gjennom `terminalSafe` (`guardedIo`); en person-id som ikke samsvarer med `CONNECTION_PERSON_ID_RE` gir en rad som ikke lar seg tolke og er aldri med her. */
const delegatedText = (rows: AccessOutlook["delegated"]): string =>
  `${rows.slice(0, SIBLINGS_SHOWN).map((d) => `${d.connection_id} (${d.status}, person ${d.person_id})`).join(", ")}${rows.length > SIBLINGS_SHOWN ? ` og ${rows.length - SIBLINGS_SHOWN} til` : ""}`;

/** Linjene for en forhåndsvisning: utfallet per handlingsklasse (samme format som før), hvilken ANNEN rad som nekter (deny-wins), de andre radene og rader som ikke lot seg tolke. */
function outlookLines(subject: ConnectionRow, o: AccessOutlook, when: "now" | "after"): string[] {
  const label = when === "now" ? "tilgang akkurat nå" : "tilgang etter endringen";
  const lines = [`  ${label}, klasse A (lesing): ${decisionText(o.a)}`, `  ${label}, klasse B (skriving): ${decisionText(o.b)}`];
  const others = new Map<string, string>();
  for (const d of [o.a, o.b]) if (d.kind === "deny" && d.connection_id !== null && d.connection_id !== subject.connection_id && !others.has(d.connection_id)) others.set(d.connection_id, d.code);
  for (const [id, code] of others) {
    lines.push(`  MERK: ${id} (en ANNEN rad for ${subject.connector_id}) nekter: ${code}. Deny-wins: en tilbakekalt eller suspendert rad stopper connectoren i hele omfanget (tenant, miljø) til den er avviklet (retire) eller gjenopptatt (resume), uansett denne raden.`);
  }
  if (o.siblings.length > 0) lines.push(`  andre rader for ${subject.connector_id} i omfanget (${o.siblings.length}): ${siblingText(o.siblings)}`);
  if (o.delegated.length > 0) lines.push(`  delegerte rader for personer (${o.delegated.length}): ${delegatedText(o.delegated)}; de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også`);
  if (o.invalid > 0) lines.push(`  ADVARSEL: ${o.invalid} rad(er) for ${subject.connector_id} lot seg ikke tolke og regnes som utilgjengelige av gatewayen (fail closed); reparer dem i databasen (${UNREADABLE_HELP}).`);
  return lines;
}

/** Overlappsadvarslene fra registeret (register/link): kun id-er og faste koder, aldri en blokkering. */
function describeWarnings(io: ConnectionsCliIo, warnings: readonly ConnectionWarning[]): void {
  for (const w of warnings) {
    const ids = `${w.connection_ids.slice(0, SIBLINGS_SHOWN).join(", ")}${w.connection_ids.length > SIBLINGS_SHOWN ? ` og ${w.connection_ids.length - SIBLINGS_SHOWN} til` : ""}`;
    io.out(w.code === "second_live_connection"
      ? `  ADVARSEL: en annen levende tilkobling finnes allerede for samme connector, miljø og modus (${ids}). To levende rader for samme sak er sjelden meningen; avvikle den som er overflødig (retire). Dette blokkerer ikke.`
      : `  ADVARSEL: connectoren er STOPPET i dette omfanget av en annen rad (${ids}: tilbakekalt eller suspendert; deny-wins): kall nektes (connection_unavailable) uansett denne raden til den raden er avviklet (retire) eller gjenopptatt (resume).`);
  }
}

async function show(ctx: RunCtx, args: ConnectionsCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const id = args.flags["connection"] as string;
  const { registry, providers } = servicesFor(ctx, ctx.pool, false);
  ctx.unreadable.reset();
  const row = await registry.get(tenant, id);
  if (row === null) {
    io.err(`${id} finnes ikke i ${tenant}`);
    return 3;
  }
  io.out("");
  io.out(`${row.connection_id} i ${row.tenant_id}`);
  io.out(`  miljø=${row.environment}  modus=${row.mode}  connector=${row.connector_id}  etikett=${row.account_label}  status=${row.status} (endret ${row.status_changed_at})`);
  io.out(`  datakasse=${row.data_class}  omfang=${row.scopes.length === 0 ? "ingen" : row.scopes.join(",")}${row.delegated_person_id !== null ? `  person=${row.delegated_person_id}` : ""}  secret_ref=${row.secret_ref_id ?? "ikke knyttet"}`);
  io.out(`  verifisering=${row.verification_status}  verifisert ${iso(row.verified_at)}  frist ${iso(row.verification_expires_at)}`);
  io.out(`  opprettet ${row.created_at} av ${row.created_by}`);
  const gated = (row.mode === "ai_provider" || row.mode === "delegated_user") && isPersonDataClass(row.data_class);
  if (gated) {
    const providerRows: readonly ProviderVerificationRow[] = (await providers.rowsForEvaluation(tenant, row.connector_id)).rows;
    const listed = await providers.list(tenant, { provider: row.connector_id });
    io.out(`  provider-verifisering for ${row.connector_id} (${row.mode === "ai_provider" ? "ai_data_egress" : "delegated_person_data"}): ${providerRows.length === 0 ? "INGEN RADER (sperret: kjør provider-seed)" : listed.map((p) => `${p.kind}=${p.status}`).join(", ") || "ingen lesbare rader (sperret)"}`);
  }
  // En delegert tilkobling avhenger i tillegg av personens medlemskap og organisasjonens livssyklus, som gatewayen leser ved HVERT kall; utfallet under er for personen slik det står akkurat nå.
  if (row.mode === "delegated_user") io.out("  tilgang akkurat nå: avhenger av personens medlemskap og organisasjonens livssyklus (leses ved HVERT kall; utfallet under gjelder personen slik det står nå)");
  for (const line of outlookLines(row, await accessOutlook(ctx, row), "now")) io.out(line);
  const events = await registry.events(tenant, id);
  io.out(`  hendelser (${events.length}):`);
  for (const e of events.slice(-50)) io.out(`    ${e.occurred_at}  ${e.event_type}  ${e.from_status ?? "-"} -> ${e.to_status}  årsak=${e.reason_code}  aktør=${e.actor}${e.correlation !== null ? `  korrelasjon=${e.correlation}` : ""}`);
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- skriving

/** `describe` kan melde en exit-kode (en delvis feilet kjøring er aldri «ok»). */
interface CliExit {
  readonly exit: number;
}
const exitOf = (value: unknown): number => (typeof value === "object" && value !== null && typeof (value as CliExit).exit === "number" ? (value as CliExit).exit : 0);

/**
 * Felles slutt for en skrivende kommando: DRY-RUN uten `--confirm`; feil `--confirm` = exit 2; ellers UTFØR. Planen (`plan`) og vurderingen skrives FØRST etter at dry-run er godkjent av reglene (en avvist verdi gjengis aldri). `describe` kan returnere `{ exit }` ulik 0: en plan med feil
 * utføres ikke, og en utført kjøring med feil er exit 3.
 */
async function planThenMaybeExecute<T>(
  ctx: RunCtx, confirmWith: string, confirm: string | undefined, run: (services: Services) => Promise<T>, plan: (planned: T) => void, describe: (result: T, executed: boolean) => void | CliExit, limit?: number
): Promise<number> {
  const { io } = ctx;
  let planned: T;
  try {
    ctx.unreadable.reset();
    planned = await run(servicesFor(ctx, rollbackPool(ctx.pool), false, limit));
  } catch (err) {
    return refused(io, err);
  }
  io.out("");
  plan(planned);
  const plannedCode = exitOf(describe(planned, false));
  if (plannedCode !== 0) return plannedCode;
  if (confirm === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre, kjør samme kommando med  --confirm ${confirmWith}`);
    return 0;
  }
  if (confirm !== confirmWith) {
    io.err(`--confirm må være NØYAKTIG ${confirmWith} - ingenting er skrevet`);
    return 2;
  }
  let done: T;
  try {
    ctx.unreadable.reset();
    done = await run(servicesFor(ctx, ctx.pool, true, limit));
  } catch (err) {
    return refused(io, err);
  }
  return exitOf(describe(done, true));
}

const INVALIDATION_HINT = "  Håndhevelsen er UMIDDELBAR (gatewayen leser registeret ved hvert kall). Cacher i api/worker invalideres av hendelseskøen (pollintervall, standard 10 s); CLI-prosessen har selv ingen cacher.";

function describeDependents(io: ConnectionsCliIo, change: ConnectionChange, executed: boolean): void {
  const d = change.dependents;
  if (d === null) return;
  io.out(`  ${executed ? "utført" : "ville skje"} i samme transaksjon: ${d.confirmations_expired} ventende bekreftelse(r) for connectorens verktøy utløpt; ${d.jobs_affected} levende delegert(e) jobb(er) berørt (nektes ved neste gatewaykall${d.tools_mapped ? "" : "; connectoren har ingen kjente verktøy-id-er i katalogen: ingen kobling kunne gjøres"}).`);
}

async function register(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const input = {
    tenant_id: tenant, environment: f["environment"], mode: f["mode"], connector_id: f["connector"], account_label: f["label"], data_class: f["data-class"],
    scopes: f["scopes"] === undefined ? [] : f["scopes"].split(","), secret_ref_id: f["secret-ref"] ?? null, delegated_person_id: f["person"] ?? null
  };
  const correlationId = correlation();
  return planThenMaybeExecute(ctx, tenant, f["confirm"], (s) => s.registry.registerWithWarnings(input, actor, correlationId), ({ row, warnings }) => {
    io.out(`Plan (ingenting er skrevet ennå): registrer en tilkobling i ${tenant}: miljø ${row.environment}, modus ${row.mode}, connector ${row.connector_id}, etikett ${row.account_label}, datakasse ${row.data_class}, ${row.scopes.length} omfang`);
    io.out(`  secret_ref=${row.secret_ref_id ?? "ikke knyttet (bruk link)"}${row.delegated_person_id !== null ? `, person=${row.delegated_person_id}` : ""}; id genereres ved utførelse. Statusen blir pending (kun ren lesing slipper gjennom) og verifiseringen unverified.`);
    if ((row.mode === "ai_provider" || row.mode === "delegated_user") && isPersonDataClass(row.data_class)) {
      io.out(`  MERK: provider-verifiseringen for ${row.connector_id} startes (juridisk og teknisk, not_started) og SPERRER ${row.mode === "ai_provider" ? "AI-utsending av persondata" : "delegert persondata"} til den er godkjent eller fritatt (provider-set).`);
    }
    describeWarnings(io, warnings);
  }, ({ row, warnings }, executed) => {
    if (!executed) {
      io.out("  vurdering: lovlig.");
      return;
    }
    io.out(`Utført: registrert ${row.connection_id} (pending, unverified; revisjon connection.registered og hendelse skrevet).`);
    describeWarnings(io, warnings);
    io.out("  Neste: verify (registrer et kontrollresultat), deretter activate. Uregistrerte tilkoblinger (alle dine eksisterende connectors) er den eldre stien UENDRET.");
  });
}

async function link(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const id = f["connection"] as string;
  const correlationId = correlation();
  return planThenMaybeExecute(ctx, id, f["confirm"], (s) => s.registry.link(tenant, id, f["secret-ref"] as string, actor, correlationId), () => {
    io.out(`Plan (ingenting er skrevet ennå): knytt ${id} i ${tenant} til ${f["secret-ref"]} (samme tenant, levende, samme miljø og connector; aldri fjernet, kun byttet). Å BYTTE et secret_ref på en verifisert tilkobling utløper verifiseringen (den må gjøres på nytt med verify før activate).`);
  }, (res, executed) => {
    io.out(executed ? (res.changed ? `Utført: ${id} er knyttet til ${f["secret-ref"]} (hendelse linked).` : `Ingen endring: ${id} var allerede knyttet til ${f["secret-ref"]}.`) : `  vurdering: lovlig (${res.changed ? "endrer secret_ref" : "ingen endring: samme secret_ref"})`);
    describeWarnings(io, res.warnings);
  });
}

async function verify(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const id = f["connection"] as string;
  const correlationId = correlation();
  const result = f["outcome"] === "verified" ? { outcome: "verified" as const, expires_at: f["expires"] === undefined ? null : (parseInstant(f["expires"]) as Date) } : { outcome: "failed" as const };
  return planThenMaybeExecute(ctx, id, f["confirm"], (s) => s.registry.recordVerification(tenant, id, result, actor, correlationId), () => {
    io.out(`Plan (ingenting er skrevet ennå): registrer resultatet «${f["outcome"]}» for ${id}${f["expires"] !== undefined ? ` med frist ${f["expires"]}` : ""}. Ingen leverandørkall gjøres her: dette er eierens/probens RESULTAT. En mislykket verifisering av en aktiv tilkobling gir degraded (en måling, aldri en sperre).`);
  }, (change, executed) => {
    io.out(executed ? (change.changed ? `Utført: ${id} er nå verifisering=${change.row.verification_status}, status=${change.row.status}.` : `Ingen endring: ${id} har allerede dette resultatet.`) : `  vurdering: lovlig (${change.changed ? `verifisering ${change.row.verification_status}, status ${change.row.status}` : "ingen endring"})`);
  });
}

async function activate(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const id = f["connection"] as string;
  const allowUnverified = args.bools.has("allow-unverified");
  const correlationId = correlation();
  return planThenMaybeExecute(ctx, id, f["confirm"], (s) => s.registry.activate(tenant, id, actor, { allowUnverified }, correlationId), () => {
    io.out(`Plan (ingenting er skrevet ennå): aktiver ${id} (pending -> active). Krever et knyttet secret_ref (unntatt for ai_provider)${allowUnverified ? "; UVERIFISERT aktivering er ditt uttrykkelige valg (årsak owner_decision)" : " og en verifisert tilkobling"}. En delegert tilkobling krever brukbart medlemskap og aktiv organisasjon.`);
  }, (change, executed) => {
    io.out(executed ? (change.changed ? `Utført: ${id} er nå ${change.row.status}.` : `Ingen endring: ${id} var allerede ${change.row.status}.`) : `  vurdering: lovlig (${change.changed ? `pending -> ${change.row.status}` : "ingen endring"})`);
  });
}

/** suspend, resume, revoke og retire for ÉN tilkobling (`--confirm` = tilkoblings-id). */
async function statusChange(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const id = f["connection"] as string;
  const reason = f["reason"] as ConnectionReasonCode;
  const correlationId = correlation();
  ctx.unreadable.reset();
  const row = await servicesFor(ctx, ctx.pool, false).registry.get(tenant, id);
  if (row === null) {
    io.err(`${id} finnes ikke i ${tenant} - ingenting er endret`);
    return 3;
  }
  const what: Record<string, string> = {
    suspend: "suspendering (frys av ÉN tilkobling i ÉN organisasjon; kall som treffer den nektes med connection_unavailable). Gjenopptas med resume; den globale fryseren og andre organisasjoner er urørt",
    resume: "gjenopptakelse (tilbake til det den var før suspenderingen). En delegert tilkobling krever brukbart medlemskap og aktiv organisasjon nå",
    revoke: "TILBAKEKALLING (endestasjon for bruk: kommer aldri tilbake, kun retire). Ventende bekreftelser for connectorens verktøy utløper og berørte jobber nektes ved neste kall",
    retire: "avvikling (terminal): registreringen er slutt og etiketten/personen frigis til en ny registrering. Sletter aldri en verdi"
  };
  // Endringen OG hva gatewayen avgjør for connectoren etterpå (alle radene, deny-wins; F2): leses i samme kjøring, både i dry-run (de andre radene slik de er, denne raden slik den ville bli) og ved utførelse.
  const run = async (s: Services): Promise<{ change: ConnectionChange; outlook: AccessOutlook }> => {
    let change: ConnectionChange;
    switch (args.command) {
      case "suspend": change = await s.registry.suspend(tenant, id, reason, actor, correlationId); break;
      case "resume": change = await s.registry.resume(tenant, id, reason, actor, correlationId); break;
      case "revoke": change = await s.registry.revoke(tenant, id, reason, actor, correlationId); break;
      default: change = await s.registry.retire(tenant, id, reason, actor, correlationId);
    }
    return { change, outlook: await accessOutlook(ctx, row, change.row) };
  };
  return planThenMaybeExecute(ctx, id, f["confirm"], run, () => {
    io.out(`Plan (ingenting er skrevet ennå): ${id} i ${tenant} (${row.environment}, ${row.mode}, ${row.connector_id}, status ${row.status}): ${what[args.command] ?? args.command} (årsak ${reason})`);
    if ((args.command === "revoke" || args.command === "suspend") && row.secret_ref_id !== null) {
      io.out("  MERK: dette stopper kall via tilkoblingsregisteret. Leverandørens nøkkel er uendret: kall tilbake nøkkelen også hos leverandøren (og i hvelvet via vault-refs revoke) om den kan være kompromittert.");
    }
  }, ({ change, outlook }, executed) => {
    io.out(executed ? (change.changed ? `Utført: ${id} er nå ${change.row.status}. Hendelse og revisjon er skrevet.` : `Ingen endring: ${id} var allerede ${change.row.status}.`) : `  vurdering: lovlig (${change.changed ? `${row.status} -> ${change.row.status}` : `ingen endring: allerede ${change.row.status}`})`);
    describeDependents(io, change, executed);
    if ((args.command === "revoke" || args.command === "suspend") && change.row.status === (args.command === "revoke" ? "revoked" : "suspended")) io.out(stopEffectText(change.row, args.command, outlook));
    for (const line of outlookLines(change.row, outlook, "after")) io.out(line);
    if (executed && change.changed && args.command !== "resume") io.out(INVALIDATION_HINT);
  });
}

/**
 * Hva en tilbakekalling/suspendering faktisk gjør (deny-wins, F1/F2): raden stopper connectoren i HELE omfanget så lenge den står i den statusen, også når en annen rad for samme connector er aktiv. De andre radene listes (id og status; aldri en verdi).
 */
function stopEffectText(row: ConnectionRow, command: "revoke" | "suspend", outlook: AccessOutlook): string {
  const others = outlook.siblings.filter((s) => s.status !== "retired");
  const scope = row.mode === "delegated_user" ? `for personen ${row.delegated_person_id ?? "-"} (tenant ${row.tenant_id}, miljø ${row.environment})` : `for HELE omfanget (tenant ${row.tenant_id}, miljø ${row.environment}; også en persons delegerte tilkoblinger)`;
  const open = command === "revoke" ? "Connectoren åpnes igjen først når denne raden er avviklet (retire); en tilbakekalt rad kommer aldri tilbake." : "Connectoren åpnes igjen med resume (eller retire).";
  // «ingen andre rader» er kun sant når heller ingen delegerte rader for personer finnes (fiksrunde 2, F4): ellers sier teksten hva som faktisk mangler, og de delegerte radene står i linjen under.
  const none = outlook.delegated.length === 0 ? "ingen andre rader finnes nå" : "ingen andre ikke-delegerte rader finnes nå, men delegerte rader for personer er også berørt (listet under)";
  return `  EFFEKT (deny-wins): connectoren ${row.connector_id} er STOPPET ${scope} så lenge ${row.connection_id} er ${command === "revoke" ? "tilbakekalt" : "suspendert"}, også for andre rader for samme connector: ${others.length === 0 ? none : `${siblingText(others)} er berørt`}. ${open}`;
}

/** Nødbrems for hele organisasjonen: suspend-all/revoke-all (`--confirm` = tenant-id). */
async function orgWide(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const action = args.command === "suspend-all" ? "suspend" : "revoke";
  const reason = f["reason"] as ConnectionReasonCode;
  const filter = {
    tenant_id: tenant, action: action as "suspend" | "revoke", reason, ...(f["environment"] !== undefined ? { environment: f["environment"] as VaultEnvironment } : {}),
    ...(f["connector"] !== undefined ? { connector_id: f["connector"] } : {}), ...(f["mode"] !== undefined ? { mode: f["mode"] as ConnectionMode } : {})
  };
  const scope = [f["environment"] !== undefined ? `miljø ${f["environment"]}` : null, f["connector"] !== undefined ? `connector ${f["connector"]}` : null, f["mode"] !== undefined ? `modus ${f["mode"]}` : null].filter((x) => x !== null).join(", ");
  const correlationId = correlation();
  // Hvilke id-er kjøringen traff og hvordan (kun id-er): grunnlaget for fallbacken «én og én» når dry-run eller kjøringen feiler på en rad. Nullstilles per kjøring (dry-run og utførelse er hver sin).
  let touched: Array<{ id: string; outcome: OrgWideRowOutcome }> = [];
  const code = await planThenMaybeExecute(ctx, tenant, f["confirm"], (s) => {
    touched = [];
    return s.registry.applyToOrg(filter, actor, correlationId, (id, outcome) => {
      touched.push({ id, outcome });
    });
  }, () => {
    io.out(`Plan (ingenting er skrevet ennå): ${action === "suspend" ? "SUSPENDER" : "TILBAKEKALL"} ALLE levende tilkoblinger i ${tenant}${scope !== "" ? ` (${scope})` : ""} (årsak ${reason}).`);
    io.out(action === "suspend" ? "  Effekt: kall som treffer dem nektes umiddelbart (connection_unavailable); hver kan gjenopptas for seg med resume." : "  Effekt: kall nektes umiddelbart og tilkoblingene kommer ALDRI tilbake til bruk (kun retire); ventende bekreftelser utløper og berørte jobber nektes.");
  }, (res, executed) => {
    const skipped = res.skipped > 0 ? `, ${res.skipped} hoppet over (allerede stoppet eller avviklet)` : "";
    const failed = res.failed > 0 ? `, ${res.failed} FEILET (kjør kommandoen på nytt; ingen tilkobling står igjen som aktiv fordi en annen feilet)` : "";
    io.out(executed ? `Utført: ${res.matched} levende tilkoblinger traff filteret, ${res.changed} endret${skipped}${failed}.` : `  vurdering: ${res.matched} levende tilkoblinger treffer filteret, ${res.changed} ville bli endret${skipped}${failed}.`);
    if (res.failed > 0) describeOrgFallback(io, { tenant, action, reason }, executed, touched);
    warnIncomplete(ctx, executed);
    if (executed && res.changed > 0) io.out(INVALIDATION_HINT);
    return res.failed > 0 ? { exit: 3 } : undefined;
  });
  return code === 0 && ctx.unreadable.any() ? 3 : code;
}

const FALLBACK_SHOWN = 200;

/**
 * Nødbremsen feilet på en rad: en plan med feil UTFØRES ikke (bevisst: aldri en halvferdig nødbrems uten at eieren ser det), så i en nødsituasjon må tilkoblingene tas én og én. Her står kommandoen per tilkobling (kun id-er og faste koder, aldri en verdi).
 * Dry-run: ALLE rader kjøringen ville ha rørt (ingen er endret ennå). Utført kjøring: kun de som FEILET (resten er endret).
 */
function describeOrgFallback(io: ConnectionsCliIo, scope: { tenant: string; action: "suspend" | "revoke"; reason: string }, executed: boolean, touched: ReadonlyArray<{ id: string; outcome: OrgWideRowOutcome }>): void {
  const ids = touched.filter((t) => (executed ? t.outcome === "failed" : t.outcome === "changed" || t.outcome === "unchanged" || t.outcome === "failed")).map((t) => t.id).sort();
  if (ids.length === 0) return;
  io.out(`  FALLBACK: ${executed ? "tilkoblingene som FEILET" : "ingen tilkobling er endret fordi planen feilet; ta tilkoblingene én og én"} (${ids.length}); kjør per tilkobling:`);
  for (const id of ids.slice(0, FALLBACK_SHOWN)) io.out(`    ${scope.action} --tenant ${scope.tenant} --connection ${id} --reason ${scope.reason} --confirm ${id}`);
  if (ids.length > FALLBACK_SHOWN) io.out(`    ... og ${ids.length - FALLBACK_SHOWN} til (list --tenant ${scope.tenant} --status active for resten)`);
}

function describeSweep(io: ConnectionsCliIo, o: SweepOutcome, executed: boolean): void {
  const verb = executed ? "" : "ville ";
  io.out(`  ${o.tenant_id}: ${o.scanned} levende gjennomgått; ${verb}suspendert ${o.suspended}, tilbakekalt ${o.revoked}, degradert ${o.degraded}, gjenopprettet ${o.recovered}, verifisering utløpt ${o.verification_expired}, provider-verifiseringer utløpt ${o.provider_verifications_expired}; hoppet over ${o.skipped}, feilet ${o.failed}, ikke tolkbare ${o.unreadable}${o.truncated ? "; TAK NÅDD (flere rader finnes: kjør med høyere --limit)" : ""}`);
}

async function sweep(ctx: RunCtx, args: ConnectionsCliArgs): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const all = args.bools.has("all");
  const tenant = f["tenant"];
  const limit = f["limit"] === undefined ? undefined : Number(f["limit"]);
  let incomplete = false;
  const code = await planThenMaybeExecute(ctx, all ? "all" : (tenant as string), f["confirm"], async (s) => {
    if (all) return s.sweeper.sweepAll(200, correlation());
    return { tenants: 1, outcomes: [await s.sweeper.sweepTenant(tenant as string, correlation())], failed_tenants: 0, truncated: false };
  }, () => {
    io.out(`Plan (ingenting er skrevet ennå): periodisk gjennomgang av ${all ? "ALLE tenanter" : tenant}: strammer inn (delegerte tilkoblinger etter medlem og organisasjon: suspender/tilbakekall), speiler rotasjon og verifisering som degraded (en MÅLING, aldri en sperre), utløper provider-verifiseringer. LØSNER ALDRI (en gjenopptakelse er alltid din handling). Idempotent.`);
  }, (res, executed) => {
    let problem = false;
    for (const o of res.outcomes) {
      if (o.suspended + o.revoked + o.degraded + o.recovered + o.verification_expired + o.provider_verifications_expired + o.failed + o.unreadable > 0 || o.truncated || !all) describeSweep(io, o, executed);
      if (o.failed > 0 || o.unreadable > 0 || o.truncated) problem = true;
    }
    if (all) io.out(`  ${res.tenants} tenanter gjennomgått${res.failed_tenants > 0 ? `, ${res.failed_tenants} FEILET (kjør på nytt)` : ""}${res.truncated ? "; TAK NÅDD (flere tenanter finnes)" : ""}`);
    if (res.failed_tenants > 0 || res.truncated) problem = true;
    if (problem) incomplete = true;
    warnIncomplete(ctx, executed);
    if (executed && res.outcomes.some((o) => o.suspended + o.revoked > 0)) io.out(INVALIDATION_HINT);
    return executed && problem ? { exit: 3 } : undefined;
  }, limit);
  return code === 0 && (incomplete || ctx.unreadable.any()) ? 3 : code;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- provider-verifisering

async function providerList(ctx: RunCtx, args: ConnectionsCliArgs): Promise<number> {
  const { io } = ctx;
  const tenant = args.flags["tenant"] as string;
  const provider = args.flags["provider"];
  ctx.unreadable.reset();
  const rows = await servicesFor(ctx, ctx.pool, false).providers.list(tenant, provider !== undefined ? { provider } : {});
  io.out("");
  io.out(`Provider-verifiseringer i ${tenant}${provider !== undefined ? `, provider ${provider}` : ""} (${rows.length}):`);
  for (const r of rows) io.out(`  ${r.verification_id}  ${r.provider}  ${r.kind}  ${r.status}  sperrer=${r.blocks.join(",")}  evidens=${r.evidence_ref ?? "-"}  verifisert ${iso(r.verified_at)}  frist ${iso(r.expires_at)}`);
  if (rows.length === 0) io.out("  ingen (en AI-provider-/delegert tilkobling med persondata starter radene ved registrering; ellers provider-seed)");
  warnUnreadable(ctx);
  io.out("");
  return 0;
}

async function providerSeed(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const providers = (f["providers"] as string).split(",");
  const correlationId = correlation();
  return planThenMaybeExecute(ctx, tenant, f["confirm"], (s) => s.providers.seedForOrganization(tenant, providers, actor, correlationId), () => {
    io.out(`Plan (ingenting er skrevet ennå): start provider-verifiseringen i ${tenant} for ${providers.join(", ")}: én juridisk og én teknisk rad hver (not_started; sperrer AI-utsending og delegert persondata til godkjent eller fritatt). Idempotent: rader som finnes røres ikke.`);
  }, (res, executed) => {
    io.out(executed ? `Utført: ${res.seeded} nye rader (revisjon provider_verification.seeded).` : `  vurdering: lovlig (${res.seeded} nye rader; allerede startede røres ikke)`);
  });
}

async function providerSet(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const id = f["verification"] as string;
  const to = f["to"] as ProviderVerificationStatus;
  const evidence = f["evidence"];
  const expires = f["expires"] === undefined ? null : (parseInstant(f["expires"]) as Date);
  const correlationId = correlation();
  const run = (s: Services): Promise<{ row: ProviderVerificationRow; changed: boolean }> => {
    switch (to) {
      case "pending": return s.providers.start(tenant, id, actor, evidence ?? null, correlationId);
      case "passed": return s.providers.pass(tenant, id, actor, evidence as string, expires, correlationId);
      case "failed": return s.providers.fail(tenant, id, actor, evidence ?? null, correlationId);
      default: return s.providers.waive(tenant, id, actor, evidence as string, expires, correlationId);
    }
  };
  return planThenMaybeExecute(ctx, id, f["confirm"], run, (res) => {
    // Planen skrives først ETTER at dry-run er godkjent av reglene: en avvist evidensreferanse (verdi-lignende) gjengis aldri.
    io.out(`Plan (ingenting er skrevet ennå): sett provider-verifiseringen ${id} (${res.row.provider}, ${res.row.kind}) til ${to}${evidence !== undefined ? ` (evidens ${evidence}${expires !== null ? `, frist ${f["expires"]}` : ""})` : ""}. Evidensen er en ugjennomsiktig referanse (aldri innholdet). ${to === "waived" ? "FRITAK er ditt uttrykkelige valg (D-41): en fritatt verifisering sperrer ikke." : "En godkjent verifisering sperrer ikke; utløpt, feilet og ikke godkjent sperrer."}${to === "pending" ? " pending settes kun fra not_started; for å starte en godkjent/feilet/utløpt verifisering på nytt bruker du provider-rerun." : ""}`);
  }, (res, executed) => {
    if (!executed) {
      io.out(`  vurdering: lovlig (${res.changed ? `går til ${res.row.status}` : `ingen endring: allerede ${res.row.status}`})`);
      return;
    }
    io.out(res.changed ? `Utført: ${id} (${res.row.provider}, ${res.row.kind}) er nå ${res.row.status}.` : `Ingen endring: ${id} var allerede ${res.row.status}.`);
  });
}

async function providerRerun(ctx: RunCtx, args: ConnectionsCliArgs, actor: string): Promise<number> {
  const { io } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const provider = f["provider"] as string;
  const reason = f["reason"] as ProviderVerificationReasonCode;
  const kind = f["kind"] as ProviderVerificationKind | undefined;
  const correlationId = correlation();
  return planThenMaybeExecute(ctx, tenant, f["confirm"], (s) => s.providers.rerun(tenant, provider, reason, actor, kind, correlationId), () => {
    io.out(`Plan (ingenting er skrevet ennå): re-kjør verifiseringen for ${provider} i ${tenant}${kind !== undefined ? ` (kun ${kind})` : " (juridisk og teknisk)"} (årsak ${reason}): godkjente/feilede/utløpte/fritatte rader går tilbake til pending, evidens og frist nullstilles, og AI-utsending og delegert persondata for provideren er SPERRET til den er godkjent på nytt.`);
  }, (res, executed) => {
    io.out(executed ? `Utført: ${res.matched} rader traff, ${res.changed} satt til pending.` : `  vurdering: ${res.matched} rader treffer, ${res.changed} ville bli satt til pending.`);
  });
}
