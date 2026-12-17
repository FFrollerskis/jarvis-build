// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  EXPERTISE_FLAG_NAME, PACK_SCOPES, PgScopeResolver, exportVersion, isPackScope, isRegistryError, listExperts, parseExpertiseFlag, registryStatus, showVersion, tenantKnown, verifyRegistry,
  type ExpertSummary, type ExportResult, type PackScope, type RegistryClock, type RegistryReadDeps, type VerifyResult, type VersionDetail
} from "@jarvis/expert-registry";
import { MAX_PACK_BYTES, quarantineRawText, registerVersion, type QuarantinedText, type RegisterResult, type RegistrationPlan } from "@jarvis/expert-registry/writer";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-EX0b (HF4 EX-0 del b, del a): EIER-CLI for ekspertregisteret, skilt fra prosess-inngangen (`expert-registry-main.ts`) slik at den kan testes uten å starte en prosess. Dette er den ENESTE koblingen til registeret: ingen HTTP-rute, ingen
 * modellverktøy og ingen jobb i api eller worker bruker det (status DORMANT: flagget er av som standard, og ingenting er verifisert på NAS). Samme autoritet som `org-admin`/`device-trust`/`authority-policy` (D-131): en EKSPLISITT eier-handling på eierens egen
 * maskin. Til forskjell fra authority-policy kjører CLI-en med RUNTIME-rollen (aldri admin): RLS, minnerom-policyene, GRANT-ene og triggerne i migrasjon 190 gjelder, og starten feiler lukket hvis rollen omgår RLS.
 *
 * Kommandoer (første argument):
 *   status  --tenant <id>                                                                                  les: flagget, om migrasjon 190 er kjørt og tellere (skriver aldri)
 *   list    --tenant <id>                                                                                  les: eksperter og versjoner; tilstanden utledes av den hash-kjedede overgangsloggen
 *   show    --tenant <id> --version <exv1_...>                                                             les: EN re-verifisert versjon som sammendrag (aldri pakketeksten)
 *   verify  --tenant <id> [--expert <id>]                                                                  les: kjeden (to uavhengige implementasjoner) og tekst, id, kolonner og projeksjoner for hver versjon
 *   import  --tenant <id> (--file <sti> | --stdin) [--quarantine <kilde-id>=<sti>]... [--confirm <tenant_id>]    registrerer et utkast som KANDIDAT (publiseres aldri her; registeret kompilerer selv)
 *   export  --tenant <id> --version <exv1_...> (--out <sti> | --stdout) [--audience <scope>] [--confirm <tenant_id>]   rettighetsfiltrert utlevering (en kilde uten eksportrett mangler); en bekreftet eksport revisjonsføres
 *
 * Sikkerhet:
 *  - `import` og `export` er en DRY-RUN uten `--confirm`; `--confirm` må være NØYAKTIG tenant-id-en (kontrolleres FØR noe leses eller skrives). Ukjente flagg og duplikater avvises (unntatt `--quarantine`, som kan gjentas høyst ti ganger med ulike kilde-id-er).
 *  - FLAGGET `JARVIS_EXPERTISE` leses KUN her (aldri i api eller worker): `true` = på; usatt, tom eller `false` = av; alt annet = ugyldig og nektes (exit 2, aldri en stille av/på). AV: `import` og `export` nektes HELT (også som dry-run) med
 *    `expertise_disabled` uten noen databasetilgang; lesekommandoene virker og sier at flagget er av.
 *  - Pakketekst er ubetrodd DATA: den skrives aldri ut (ingen claim-tekst, ingen utdrag), aldri i en feilmelding og aldri i en revisjon. Funn av hemmeligheter gjengis aldri (ikke engang type eller sti). En feil som ikke er en lukket registerfeil skrives
 *    kun som navn og kode, aldri som databasens eller systemets tekst.
 *  - UTSKRIFT: alt som skrives går gjennom `terminalSafe` (MC-4a: styre-, retnings- og usynlige tegn vises som kodepunkt). Unntaket er den eksporterte pakken (maskinlesbar JSON): den gjøres terminalsikker med JSON-escape (samme verdi, gyldig JSON), og i
 *    `--stdout`-modus går ALLE menneskelinjer til stderr slik at stdout kun er JSON.
 *  - Filer: en utkastfil og en karantenekilde må være VANLIGE filer under en hard størrelsesgrense; en utfil opprettes eksklusivt (`O_EXCL`, modus 0600: skriver aldri over en fil) FØR utleveringen revisjonsføres. Stiene gjelder INNE i containeren: på NAS brukes
 *    `--stdin` og `--stdout` (se `ops/nas/expert-registry.sh`).
 *  - Eksport er en revisjonsført utlevering (klasse B): revisjonsraden skrives i samme transaksjon som lesingen, og kan ikke trekkes tilbake hvis filskrivingen så feiler (revisjonen melder heller en utlevering for mye enn for lite).
 *
 * Exit-koder: 0 = ok/dry-run; 2 = feil bruk, ugyldig input, ugyldig flagg eller feil bekreftelse (ingenting gjort); 3 = avvist av reglene eller databasen (inkludert flagget av for import/export og migrasjon 190 ikke kjørt).
 */
export interface ExpertRegistryIo {
  out(line: string): void;
  err(line: string): void;
  /** Rå tekst til stdout: KUN den eksporterte pakkens JSON, som CLI-en selv har gjort terminalsikker. */
  raw(text: string): void;
}

export interface NewFileHandle {
  /** Skriver hele teksten og lukker filen. */
  write(text: string): void;
  /** Fjerner den (tomme) filen igjen når utleveringen ikke ble noe av. */
  abort(): void;
}

export interface ExpertRegistryContext {
  /** Den konfigurerte eieren: aktøren i revisjon og på radene. */
  readonly owner: { readonly owner_person_id: string };
  /** RUNTIME-pool (NOSUPERUSER, NOBYPASSRLS): aldri admin. */
  readonly pool: pg.Pool;
  /** Miljøet CLI-en leser flagget fra (`process.env` i prosessen). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: RegistryClock;
  readonly io: ExpertRegistryIo;
  /** Leser en vanlig fil på høyst `maxBytes` byte (kaster ellers). */
  readFile(path: string, maxBytes: number): string;
  /** Leser stdin med et hardt tak (kaster ved overskridelse). */
  readStdin(maxBytes: number): Promise<string>;
  /** Oppretter en NY fil eksklusivt (kaster hvis stien finnes). */
  openNewFile(path: string): NewFileHandle;
}

export class ExpertRegistryUsageError extends Error {}

export type ExpertRegistryCommand = "status" | "list" | "show" | "verify" | "import" | "export";

const COMMANDS: readonly ExpertRegistryCommand[] = ["status", "list", "show", "verify", "import", "export"];
/** Kommandoene som skriver eller utleverer med revisjonsrad: nektes HELT når flagget er av (også som dry-run). */
const WRITING: ReadonlySet<ExpertRegistryCommand> = new Set<ExpertRegistryCommand>(["import", "export"]);

/** Et utkast kan være pent formatert og dermed større enn sin kanoniske form; selve pakketaket (`pack_too_large`) gjelder den kanoniske teksten. */
export const MAX_DRAFT_BYTES = 2 * MAX_PACK_BYTES;
export const MAX_QUARANTINE_BYTES = 4_194_304;
export const MAX_QUARANTINE_SOURCES = 10;
const MAX_PATH_CHARS = 4096;

interface Spec {
  readonly flags: readonly string[];
  readonly required: readonly string[];
  /** Flagg uten verdi. */
  readonly switches?: readonly string[];
  /** Flagg med verdi som kan gjentas. */
  readonly repeatable?: readonly string[];
}

const SPECS: Readonly<Record<ExpertRegistryCommand, Spec>> = {
  status: { flags: ["tenant"], required: ["tenant"] },
  list: { flags: ["tenant"], required: ["tenant"] },
  show: { flags: ["tenant", "version"], required: ["tenant", "version"] },
  verify: { flags: ["tenant", "expert"], required: ["tenant"] },
  import: { flags: ["tenant", "file", "confirm"], required: ["tenant"], switches: ["stdin"], repeatable: ["quarantine"] },
  export: { flags: ["tenant", "version", "out", "audience", "confirm"], required: ["tenant", "version"], switches: ["stdout"] }
};

export interface ExpertRegistryArgs {
  readonly command: ExpertRegistryCommand;
  readonly tenant: string;
  readonly version: string | null;
  readonly expert: string | null;
  readonly file: string | null;
  readonly stdin: boolean;
  readonly quarantine: ReadonlyArray<{ readonly source_id: string; readonly path: string }>;
  readonly out: string | null;
  readonly stdout: boolean;
  readonly audience: PackScope | null;
  readonly confirm: string | null;
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const VERSION_PATTERN = /^exv1_[a-f0-9]{64}$/;
const EXPERT_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const QUARANTINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const NUL = String.fromCharCode(0);

const usage = (message: string): ExpertRegistryUsageError => new ExpertRegistryUsageError(message);

function assertPath(flag: string, value: string): void {
  if (value.length === 0 || value.length > MAX_PATH_CHARS || value.includes(NUL)) throw usage(`${flag} må være en sti på 1-${MAX_PATH_CHARS} tegn uten nulltegn`);
}

function parseQuarantine(entries: readonly string[]): Array<{ source_id: string; path: string }> {
  if (entries.length > MAX_QUARANTINE_SOURCES) throw usage(`høyst ${MAX_QUARANTINE_SOURCES} --quarantine`);
  const seen = new Set<string>();
  const parsed: Array<{ source_id: string; path: string }> = [];
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at <= 0 || at === entry.length - 1) throw usage("--quarantine må være <kilde-id>=<sti>");
    const sourceId = entry.slice(0, at);
    const path = entry.slice(at + 1);
    if (!QUARANTINE_ID_PATTERN.test(sourceId)) throw usage("--quarantine: kilde-id må være a-z, A-Z, 0-9, punktum, bindestrek og understrek (1-96 tegn)");
    assertPath("--quarantine", path);
    if (seen.has(sourceId)) throw usage("--quarantine: samme kilde-id er oppgitt flere ganger");
    seen.add(sourceId);
    parsed.push({ source_id: sourceId, path });
  }
  return parsed;
}

export function parseExpertRegistryArgs(argv: readonly string[]): ExpertRegistryArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw usage(`kommando mangler (${COMMANDS.join(", ")})`);
  if (!(COMMANDS as readonly string[]).includes(command)) throw usage(`ukjent kommando «${command.slice(0, 40)}» (${COMMANDS.join(", ")})`);
  const name = command as ExpertRegistryCommand;
  const spec = SPECS[name];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const repeated: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw usage(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (spec.switches?.includes(key) === true) {
      if (switches.has(key)) throw usage(`--${key} er oppgitt flere ganger`);
      switches.add(key);
      continue;
    }
    const isRepeatable = spec.repeatable?.includes(key) === true;
    if (!isRepeatable && !spec.flags.includes(key)) {
      const valid = [...spec.flags, ...(spec.switches ?? []), ...(spec.repeatable ?? [])].map((f) => `--${f}`).join(", ");
      throw usage(`ukjent flagg --${key.slice(0, 40)} for ${name} (gyldige: ${valid})`);
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw usage(`--${key} mangler verdi`);
    if (isRepeatable) repeated.push(value);
    else {
      if (values.has(key)) throw usage(`--${key} er oppgitt flere ganger`);
      values.set(key, value);
    }
    i += 1;
  }
  for (const key of spec.required) {
    if (!values.has(key)) throw usage(`--${key} er påkrevd for ${name}`);
  }
  const tenant = values.get("tenant") as string;
  if (!TENANT_PATTERN.test(tenant)) throw usage("--tenant må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  const version = values.get("version") ?? null;
  if (version !== null && !VERSION_PATTERN.test(version)) throw usage("--version må være en versjons-ID (exv1_ og 64 små heksadesimale tegn)");
  const expert = values.get("expert") ?? null;
  if (expert !== null && !EXPERT_PATTERN.test(expert)) throw usage("--expert må være en ekspert-ID (a-z, 0-9, punktum, bindestrek og understrek; høyst 80 tegn)");
  const file = values.get("file") ?? null;
  if (file !== null) assertPath("--file", file);
  const out = values.get("out") ?? null;
  if (out !== null) assertPath("--out", out);
  const stdin = switches.has("stdin");
  const stdout = switches.has("stdout");
  if (name === "import" && stdin === (file !== null)) throw usage("oppgi NØYAKTIG én av --file <sti> og --stdin");
  if (name === "export" && stdout === (out !== null)) throw usage("oppgi NØYAKTIG én av --out <sti> og --stdout");
  const quarantine = parseQuarantine(repeated);
  const audienceRaw = values.get("audience") ?? null;
  if (audienceRaw !== null && !isPackScope(audienceRaw)) throw usage(`--audience må være en av ${PACK_SCOPES.join(", ")}`);
  const confirm = values.get("confirm") ?? null;
  if (confirm !== null && confirm !== tenant) throw usage(`--confirm må være NØYAKTIG tenant-id-en (${tenant})`);
  return { command: name, tenant, version, expert, file, stdin, quarantine, out, stdout, audience: audienceRaw, confirm };
}

const USAGE = `bruk: expert-registry-main.ts <${COMMANDS.join("|")}> --tenant <id> ... (import og export er dry-run uten --confirm <tenant-id> og krever ${EXPERTISE_FLAG_NAME}=true; se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md)`;

/** Pakker `io` slik at HVER linje går gjennom `terminalSafe` (MC-4a); kun `raw` (den eksporterte pakkens JSON) går urørt videre, og er allerede gjort terminalsikker av `jsonTerminalSafe`. */
export function guardedIo(io: ExpertRegistryIo): ExpertRegistryIo {
  return { out: (line) => io.out(terminalSafe(line)), err: (line) => io.err(terminalSafe(line)), raw: (text) => io.raw(text) };
}

/**
 * Gjør en JSON-tekst trygg å vise og å `cat`e: hvert styre-, retnings- eller usynlig tegn (unntatt linjeskift) erstattes av en JSON-u-escape (backslash, u og fire heksadesimale tegn; tegn over BMP og enslige surrogater som surrogatenheter).
 * JSON har ingen blanktegn utenfor strenger annet enn linjeskift, og `JSON.stringify` har allerede escapet styretegnene inne i strenger, så resultatet er gyldig JSON med SAMME verdi. Hvilke tegn som er usikre avgjøres av `terminalSafe`
 * (ett sted eier tegnmengden).
 */
export function jsonTerminalSafe(text: string): string {
  const backslash = String.fromCharCode(92);
  const escape = (unit: number): string => `${backslash}u${unit.toString(16).padStart(4, "0")}`;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) as number;
    const width = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + width);
    if (cp === 0x0a || (cp >= 0x20 && cp < 0x7f) || terminalSafe(ch) === ch) out += ch;
    else if (width === 2) out += escape(text.charCodeAt(i)) + escape(text.charCodeAt(i + 1));
    else out += escape(cp);
    i += width;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Visning (rene funksjoner, testet). Ingen av dem skriver pakketekst: kun identifikatorer, tellere og lukkede tilstander.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const flagLine = (on: boolean): string => `${EXPERTISE_FLAG_NAME}: ${on ? "på" : "av"}`;

export function describePlan(plan: RegistrationPlan): string[] {
  const c = plan.compile;
  const lines = [
    `  ekspert: ${plan.expert_id} (${plan.new_expert ? "ny" : "finnes fra før"})   domene: ${plan.domain}   risikoklasse: ${plan.risk_class}`,
    `  scope: ${plan.scope_kind}   minneområde: ${plan.memory_space_id}`,
    `  versjon: ${plan.version_id}   forrige: ${plan.previous_version_id ?? "-"}`,
    `  claims: ${plan.claim_count}   kilder: ${plan.source_count}   kanonisk størrelse: ${plan.canonical_bytes} byte`,
    `  kompilering: felt skannet=${c.fields_scanned} usynlige tegn fjernet=${c.invisible_stripped} nøytraliserte felt=${c.neutralized_fields} avviste felt=${c.rejected_fields} injeksjonsfunn=${c.security_event ? "ja" : "nei"} ordrett-kontroll=${c.verbatim_checked ? "kjørt" : "ikke kjørt (ingen karantenekilder oppgitt)"}`
  ];
  if (c.neutralized_fields > 0 || c.invisible_stripped > 0) {
    lines.push("  MERK: kompilatoren endret utkastet (nøytraliserte felt eller fjernede usynlige tegn): den lagrede versjonen er den KOMPILERTE, ikke ordrett det du leverte.");
  }
  return lines;
}

export function describeExpert(expert: ExpertSummary): string[] {
  const lines = [`  ${expert.expert_id}   domene: ${expert.domain}   scope: ${expert.scope_kind}   minneområde: ${expert.memory_space_id}   jurisdiksjoner: [${expert.jurisdictions.join(",")}]`];
  for (const v of expert.versions) {
    lines.push(
      `    ${v.version_id}   tilstand: ${v.state ?? "ukjent"}   risiko: ${v.risk_class}   claims: ${v.claim_count}   kilder: ${v.source_count}   registrert: ${v.registered_at ?? "-"}   publisert: ${v.published_at ?? "-"}   forrige: ${v.previous_version_id === null ? "-" : v.previous_version_id.slice(0, 17)}`
    );
  }
  return lines;
}

export function describeVersion(detail: VersionDetail): string[] {
  const lines = [
    `  ekspert: ${detail.expert_id}   domene: ${detail.domain}   jurisdiksjoner: [${detail.jurisdictions.join(",")}]`,
    `  scope: ${detail.scope_kind}   minneområde: ${detail.memory_space_id}   risikoklasse: ${detail.risk_class}   tilstand: ${detail.state}`,
    `  forrige versjon: ${detail.previous_version_id ?? "-"}`,
    `  claims: ${detail.claim_count}   kilder: ${detail.source_count}   ferskhetsvindu: ${detail.freshness_window_days} dager   kanonisk størrelse: ${detail.canonical_bytes} byte`,
    `  kompileringsrapport (avtrykk): ${detail.compile_report_digest}`,
    `  overganger (${detail.transitions.length}):`
  ];
  for (const t of detail.transitions) lines.push(`    #${t.seq} ${t.kind} ${t.at}${t.freshness_outcome === null ? "" : ` (${t.freshness_outcome})`}`);
  return lines;
}

export function describeVerification(result: VerifyResult): string[] {
  const lines: string[] = [];
  for (const e of result.experts) {
    lines.push(e.ok ? `  ${e.expert_id}: ok (${e.versions_checked} versjon(er) kontrollert)` : `  ${e.expert_id}: FEIL (${e.versions_checked} versjon(er) kontrollert): ${e.problems.join(", ")}`);
  }
  return lines;
}

/** Hva rettighetsfilteret utelot, KUN som tellere per type (id-er og årsaker kan avsløre at en kilde finnes, og vises aldri). */
export function describeExport(result: Pick<ExportResult, "version_id" | "state" | "pack" | "excluded">): string[] {
  const kinds = new Map<string, number>();
  for (const item of result.excluded) kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1);
  const byKind = [...kinds.keys()].sort().map((kind) => `${kind}=${kinds.get(kind) ?? 0}`).join(" ");
  return [
    `  versjon: ${result.version_id}   tilstand: ${result.state}`,
    `  tas med: claims=${result.pack?.claims.length ?? 0} kilder=${result.pack?.sources.length ?? 0}`,
    `  utelatt av rettighetsfilteret: ${result.excluded.length === 0 ? "ingenting" : `${result.excluded.length} (${byKind}); hvilke og hvorfor vises aldri her`}`
  ];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Feil
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const HINTS: Readonly<Record<string, string>> = {
  expertise_disabled: `${EXPERTISE_FLAG_NAME} er av: import og export er avslått (også som dry-run). Ingenting er lest eller skrevet i databasen.`,
  secret_in_pack: "utkastet ser ut til å inneholde en hemmelighet (funnet gjengis aldri, ikke engang type eller sti): fjern den og prøv igjen",
  compile_rejected: "kompileringen avviste utkastet (årsakene står under; ingen tekst fra utkastet gjengis)",
  invalid_input: "inndata er ugyldig og ble avvist før databasen ble rørt (detaljen etter kolonet navngir feltet eller årsaken; pack_not_utf8: utkastet er ikke gyldig UTF-8 tekst, lagre det som UTF-8 og prøv igjen)",
  pack_too_large: `pakken er for stor (høyst ${MAX_PACK_BYTES} byte kanonisk tekst), eller utkastet bryter en strukturgrense (detaljen etter kolonet navngir den: claims, sources, array, nodes eller depth)`,
  scope_unresolvable: "scope kan ikke bevises for tenanten (empire og deling på tvers av organisasjoner avvises lukket; referansene må finnes i tenanten)",
  expert_identity_mismatch: "ekspertens identitet er endret mot den registrerte (domene, jurisdiksjoner, scope, risikoklasse eller minneområde): en ny versjon må beholde den",
  previous_required: "eksperten finnes allerede: et nytt utkast må sette previous_version_id til forrige versjon",
  previous_not_found: "previous_version_id peker på en versjon som ikke finnes for denne eksperten",
  idempotency_conflict: "samme idempotensnøkkel er brukt for annet innhold",
  version_unknown: "versjonen finnes ikke i denne tenanten",
  version_recalled: "versjonen er tilbakekalt og utleveres ikke",
  integrity_failed: "den lagrede versjonen består ikke re-verifiseringen: kjør verify",
  chain_broken: "overgangskjeden er ødelagt: kjør verify",
  tenant_mismatch: "databasen avviste raden for denne tenanten (RLS)"
};

const STORE_HINTS: Readonly<Record<string, string>> = {
  "42p01": "migrasjon 190 er ikke kjørt (registertabellene finnes ikke)",
  "23503": "tenanten finnes ikke (fremmednøkkel)",
  "42501": "runtime-rollen mangler rettighet (er migrasjon 190 kjørt, og er CLI-en koblet til runtime-rollen?)",
  unknown: "databasen kunne ikke nås eller ga en uventet feil"
};

function hintFor(code: string, detail: string | null): string | undefined {
  if (code === "store_error" && detail !== null) return STORE_HINTS[detail];
  return HINTS[code];
}

const SAFE_LABEL = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/** Navn og kode på en uventet feil: aldri meldingen (en databasefeil kan bære verdier, bruker eller tilkoblingsadresse). Brukes også av prosess-inngangen. */
export function describeUnexpectedError(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  const code = (error as { code?: unknown } | null)?.code;
  const parts = [typeof name === "string" && SAFE_LABEL.test(name) ? name : "Error"];
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,16}$/.test(code)) parts.push(code);
  return parts.join(" ");
}

const closed = (code: string, detail: string | null): string => `${code}${detail === null ? "" : `:${detail}`}`;

/** Filgrensesnittet melder at bytene ikke er gyldig UTF-8 med den lukkede koden `pack_not_utf8` (CLI-logikken kjenner den på koden, ikke på klassen: den importerer ikke filgrensesnittet). */
const isNotUtf8 = (error: unknown): boolean => typeof error === "object" && error !== null && (error as { code?: unknown }).code === "pack_not_utf8";

/** Ugyldig input avgjort før databasen: lukket `avvist: invalid_input:<detalj>` (aldri teksten) og exit 2, som andre bruksfeil. */
function rejectInput(io: ExpertRegistryIo, detail: string, hint: string = HINTS.invalid_input as string): number {
  io.err(`avvist: ${closed("invalid_input", detail)}`);
  io.err(`  ${hint}`);
  return 2;
}

function reportFailure(io: ExpertRegistryIo, error: unknown): number {
  if (isRegistryError(error)) {
    io.err(`avvist: ${closed(error.code, error.detail)}`);
    const hint = hintFor(error.code, error.detail);
    if (hint !== undefined) io.err(`  ${hint}`);
    return 3;
  }
  io.err(`intern feil: ${describeUnexpectedError(error)} (meldingen gjengis ikke)`);
  return 3;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kjøring
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/ugyldig flagg/feil bekreftelse, 3 = avvist av reglene eller databasen. */
export async function runExpertRegistryCli(argv: readonly string[], rawCtx: ExpertRegistryContext): Promise<number> {
  // HVER linje (også en feilmelding som gjentar et argument med ESC eller retningstegn) går gjennom `terminalSafe`; kun den eksporterte pakkens JSON bruker `raw`.
  const ctx: ExpertRegistryContext = { ...rawCtx, io: guardedIo(rawCtx.io) };
  const { io } = ctx;
  let args: ExpertRegistryArgs;
  try {
    args = parseExpertRegistryArgs(argv);
  } catch (error) {
    if (!(error instanceof ExpertRegistryUsageError)) throw error;
    io.err(error.message);
    io.err(USAGE);
    return 2;
  }
  const flag = parseExpertiseFlag(ctx.env);
  if (flag === "invalid") {
    // verdien gjengis aldri (den kan være hva som helst); kun variabelnavnet og de gyldige verdiene
    io.err(`${EXPERTISE_FLAG_NAME} har en ugyldig verdi: kun «true» (på) eller usatt, tom eller «false» (av) er gyldig. Ingenting er lest eller skrevet.`);
    return 2;
  }
  const on = flag === "on";
  if (!on && WRITING.has(args.command)) {
    // FØR enhver databasetilgang: flagget av betyr null skriving og null lesing for de skrivende kommandoene
    io.err(`avvist: ${closed("expertise_disabled", null)}`);
    io.err(`  ${HINTS["expertise_disabled"] as string}`);
    return 3;
  }
  try {
    const read: RegistryReadDeps = { pool: ctx.pool, clock: ctx.clock };
    switch (args.command) {
      case "status": return await statusCommand(ctx, read, args, on);
      case "list": return await listCommand(ctx, read, args, on);
      case "show": return await showCommand(ctx, read, args, on);
      case "verify": return await verifyCommand(ctx, read, args, on);
      case "import": return await importCommand(ctx, read, args);
      case "export": return await exportCommand(ctx, read, args);
    }
  } catch (error) {
    return reportFailure(io, error);
  }
}

/** Tenanten må finnes og migrasjon 190 være kjørt FØR en kommando går videre (en tydelig melding i stedet for en fremmednøkkel- eller tabellfeil). `null` = fortsett; ellers exit-koden. */
async function preflight(ctx: ExpertRegistryContext, read: RegistryReadDeps, tenant: string): Promise<number | null> {
  if (!(await tenantKnown(read, tenant))) {
    ctx.io.err(`${tenant} finnes ikke`);
    return 3;
  }
  if (!(await registryStatus(read, tenant)).migration_applied) {
    ctx.io.err("migrasjon 190 er ikke kjørt: ekspertregisteret finnes ikke i databasen ennå (kjør migreringene i migrate-tjenesten; se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md)");
    return 3;
  }
  return null;
}

async function statusCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs, on: boolean): Promise<number> {
  const { io } = ctx;
  io.out(flagLine(on));
  if (!(await tenantKnown(read, args.tenant))) {
    io.err(`${args.tenant} finnes ikke`);
    return 3;
  }
  const status = await registryStatus(read, args.tenant);
  io.out(`Ekspertregister for ${args.tenant}:`);
  if (!status.migration_applied || status.counts === null) {
    io.out("  migrasjon 190: IKKE kjørt (registertabellene finnes ikke)");
    io.out("  Kjør migreringene i migrate-tjenesten før registeret brukes. Se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md.");
    return 3;
  }
  io.out("  migrasjon 190: kjørt");
  io.out(`  eksperter: ${status.counts.experts}   versjoner: ${status.counts.versions}   overganger: ${status.counts.transitions}`);
  io.out(on ? "  skrivende kommandoer (import, export): tillatt" : `  skrivende kommandoer (import, export): avslått (${EXPERTISE_FLAG_NAME} er av)`);
  io.out("  MERK: kun denne CLI-en bruker registeret. api, worker og modellene leser det ikke (ingen rute, ingen verktøy, ingen jobb); flagget leses ikke utenfor CLI-en.");
  return 0;
}

async function listCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs, on: boolean): Promise<number> {
  const { io } = ctx;
  io.out(flagLine(on));
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const experts = await listExperts(read, args.tenant);
  io.out(`${args.tenant}: ${experts.length} ekspert(er)`);
  for (const expert of experts) for (const line of describeExpert(expert)) io.out(line);
  return 0;
}

async function showCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs, on: boolean): Promise<number> {
  const { io } = ctx;
  io.out(flagLine(on));
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const detail = await showVersion(read, args.tenant, args.version as string);
  io.out(`Versjon ${detail.version_id} i ${args.tenant}:`);
  for (const line of describeVersion(detail)) io.out(line);
  return 0;
}

async function verifyCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs, on: boolean): Promise<number> {
  const { io } = ctx;
  io.out(flagLine(on));
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await verifyRegistry(read, args.tenant, args.expert === null ? {} : { expert_id: args.expert });
  io.out(`${args.tenant}: ${result.experts.length} ekspert(er) kontrollert, ${result.experts.filter((e) => !e.ok).length} med feil`);
  for (const line of describeVerification(result)) io.out(line);
  return result.ok ? 0 : 3;
}

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

function printRegister(ctx: ExpertRegistryContext, tenant: string, result: RegisterResult, confirmed: boolean): number {
  const { io } = ctx;
  if (!result.ok) {
    io.err(`avvist: ${closed(result.code, result.detail)}`);
    const hint = hintFor(result.code, result.detail);
    if (hint !== undefined) io.err(`  ${hint}`);
    for (const v of result.violations) io.err(`  ${v.stage} ${v.path}: ${v.detail}`);
    if (result.security_event) io.err("  INJEKSJONSFUNN: utkastet inneholdt mønstre som ligner instruksjoner til en modell; hendelsen er revisjonsført (kun tellere, aldri teksten).");
    return 3;
  }
  io.out("");
  io.out(`Import for ${tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  for (const line of describePlan(result.plan)) io.out(line);
  if (result.outcome === "would_register") io.out(`  DRY-RUN: ingenting er skrevet. Kjør igjen med --confirm ${tenant} for å registrere versjonen som KANDIDAT (import publiserer aldri).`);
  else if (result.outcome === "registered") io.out("  Utført: versjonen er registrert som KANDIDAT (ikke publisert). Revisjon: expertise.version_registered.");
  else io.out("  Allerede registrert: samme innhold gir samme versjons-ID, så ingenting er endret og ingenting er skrevet.");
  io.out("");
  return 0;
}

async function importCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  // input først: en fil som ikke kan leses eller ikke er JSON gir exit 2 uten noen databasetilgang
  let text: string;
  try {
    text = args.stdin ? await ctx.readStdin(MAX_DRAFT_BYTES) : ctx.readFile(args.file as string, MAX_DRAFT_BYTES);
  } catch (error) {
    if (isNotUtf8(error)) return rejectInput(io, "pack_not_utf8");
    io.err(`kunne ikke lese utkastet (finnes filen, er den en vanlig fil, og er den høyst ${MAX_DRAFT_BYTES} byte?)`);
    return 2;
  }
  let draft: unknown;
  try {
    draft = JSON.parse(stripBom(text));
  } catch {
    // JSON-feilens tekst kan gjengi et utdrag av utkastet: den skrives aldri
    io.err("utkastet er ikke gyldig JSON");
    return 2;
  }
  const quarantined: QuarantinedText[] = [];
  for (const entry of args.quarantine) {
    let raw: string;
    try {
      raw = ctx.readFile(entry.path, MAX_QUARANTINE_BYTES);
    } catch (error) {
      if (isNotUtf8(error)) return rejectInput(io, "quarantine_not_utf8", `karantenekilden ${entry.source_id} er ikke gyldig UTF-8 tekst: lagre den som UTF-8 og prøv igjen`);
      io.err(`kunne ikke lese karantenekilden ${entry.source_id} (finnes filen, er den en vanlig fil, og er den høyst ${MAX_QUARANTINE_BYTES} byte?)`);
      return 2;
    }
    quarantined.push(quarantineRawText(entry.source_id, raw));
  }
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await registerVersion(
    { pool: ctx.pool, scopes: new PgScopeResolver(ctx.pool), clock: ctx.clock },
    { tenant_id: args.tenant, draft, ...(quarantined.length === 0 ? {} : { quarantined }), person_id: ctx.owner.owner_person_id, source: "cli", dry_run: !confirmed }
  );
  return printRegister(ctx, args.tenant, result, confirmed);
}

async function exportCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  // `--stdout`: stdout er KUN den eksporterte pakken; alle menneskelinjer går til stderr
  const say = args.stdout ? (line: string): void => io.err(line) : (line: string): void => io.out(line);
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  let file: NewFileHandle | null = null;
  if (confirmed && args.out !== null) {
    // utfilen opprettes FØR utleveringen revisjonsføres: en fil som ikke kan opprettes gir aldri en revisjonsrad om en utlevering som ikke skjedde
    try {
      file = ctx.openNewFile(args.out);
    } catch {
      io.err("kunne ikke opprette utfilen (finnes den allerede, eller mangler katalogen eller rettigheten?): eksport skriver aldri over en fil");
      return 2;
    }
  }
  let result: ExportResult;
  try {
    result = await exportVersion(read, args.tenant, args.version as string, { person_id: ctx.owner.owner_person_id, source: "cli" }, { dry_run: !confirmed, ...(args.audience === null ? {} : { audience_scope: args.audience }) });
  } catch (error) {
    file?.abort();
    throw error;
  }
  say("");
  say(`Eksport fra ${args.tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  for (const line of describeExport(result)) say(line);
  if (!confirmed) {
    say(`  DRY-RUN: ingenting er skrevet eller utlevert (ingen revisjonsrad). Kjør igjen med --confirm ${args.tenant} for å utlevere ${args.stdout ? "til stdout" : "til filen"}; en bekreftet eksport revisjonsføres.`);
    say("");
    return 0;
  }
  if (result.pack === null) {
    file?.abort();
    say("  Ingenting gjenstår etter rettighetsfilteret: ingenting er utlevert og ingen fil er opprettet (revisjonsraden viser 0 utlevert).");
    say("");
    return 3;
  }
  const json = `${jsonTerminalSafe(JSON.stringify(result.pack, null, 2))}\n`;
  if (file !== null) {
    try {
      file.write(json);
    } catch {
      file.abort();
      io.err("kunne ikke skrive utfilen; revisjonsraden for utleveringen er allerede skrevet (en utlevering for mye, aldri for lite)");
      return 3;
    }
  } else {
    io.raw(json);
  }
  say(`  Utført: pakken er utlevert ${args.stdout ? "til stdout" : "til filen"}. Revisjon: expertise.version_exported.`);
  say("");
  return 0;
}
