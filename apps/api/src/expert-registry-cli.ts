// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { ApprovalRequestV2, JsonValue } from "@jarvis/contracts";
import {
  EXPERTISE_FLAG_NAME, EXPERT_VERIFY_FLAG_NAME, FRESHNESS_OUTCOMES, PACK_SCOPES, PgScopeResolver, RECALL_REASONS, RISK_CLASSES, exportVersion, isPackScope, isRegistryError, listExperts, parseExpertVerifyFlag, parseExpertiseFlag, previewRoute, registryStatus, showVersion, tenantKnown, verifyRegistry,
  type ConstitutionGatePort, type ExpertSummary, type ExportResult, type ModelCatalogPort, type PackScope, type PublicationAuthorityPort, type PublicationRequest, type RegistryClock, type RegistryReadDeps, type RegistryVerification, type RoutePreview, type VerifyResult, type VersionDetail
} from "@jarvis/expert-registry";
import {
  MAX_PACK_BYTES, preparePublication, publishVersion, quarantineRawText, recallVersion, recordFreshnessCheck, registerEvalDossier, registerVersion,
  type EvalPlan, type PublicationPlan, type PublishDeps, type QuarantinedText, type RecallVersionResult, type RegisterResult, type RegistrationPlan
} from "@jarvis/expert-registry/writer";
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
 *   (WP-EX4, med JARVIS_EXPERT_VERIFY=on: `request-publish` og `publish` tar også `--quarantine <kilde-id>=<sti>` for HVER kilde)
 *   export  --tenant <id> --version <exv1_...> (--out <sti> | --stdout) [--audience <scope>] [--confirm <tenant_id>]   rettighetsfiltrert utlevering (en kilde uten eksportrett mangler); en bekreftet eksport revisjonsføres
 *   eval-register  --tenant <id> --version <exv1_...> (--file <sti> | --stdin) [--confirm <tenant_id>]     registrerer et eval-dossier (med innholdshash per oppgave) og portens utfall for versjonen
 *   request-publish --tenant <id> --version <exv1_...> (--out <sti> | --stdout)                           skriver det enheten skal signere (v2-godkjenning); skriver ingenting i registeret
 *   publish --tenant <id> --version <exv1_...> (--approval-file <sti> | --approval-stdin) [--confirm <tenant_id>]   publiserer; ALLTID en signert v2-godkjenning (uten --confirm: kontroller uten godkjenningen forbrukes)
 *   record-check --tenant <id> --version <exv1_...> --outcome verified|failed|source_changed [--confirm <tenant_id>]  eierregistrert ferskhetskontroll
 *   recall  --tenant <id> --version <exv1_...> --reason <årsak> [--confirm <tenant_id>]                   endelig tilbakekalling (stramming: ingen signatur)
 *   route   --tenant <id> --risk-class low|medium|high --domain <d>... [--jurisdiction <j>]... [--person <id>] [--output-scope <scope>]   les: hva ruteren ville valgt (kun id-er og avslagskoder)
 *
 * Sikkerhet:
 *  - `import`, `export`, `eval-register`, `publish`, `record-check` og `recall` er en DRY-RUN uten `--confirm`; `--confirm` må være NØYAKTIG tenant-id-en (kontrolleres FØR noe leses eller skrives). Ukjente flagg og duplikater avvises (unntatt `--quarantine`,
 *    høyst ti ganger med ulike kilde-id-er, og `--domain`/`--jurisdiction`, høyst tjue ganger).
 *  - FLAGGET `JARVIS_EXPERTISE` leses KUN her (aldri i api eller worker): `true` = på; usatt, tom eller `false` = av; alt annet = ugyldig og nektes (exit 2, aldri en stille av/på). AV: de skrivende kommandoene (import, export, eval-register, request-publish,
 *    publish, record-check) nektes HELT (også som dry-run) med `expertise_disabled` uten noen databasetilgang; lesekommandoene (status, list, show, verify, route) virker og sier at flagget er av. `recall` virker UANSETT flagget (ren innstramming, ingen signatur).
 *  - VERIFIKASJON (WP-EX4): flagget `JARVIS_EXPERT_VERIFY` (leses her og av api-ens ekspertoppslag, `expert-lookup-wiring.ts`): nøyaktig `on` = på; usatt, tom eller `off` = av (alt som før); alt annet er ugyldig og nekter import, export, request-publish og publish (exit 2). På: registeret avviser
 *    injisert og rettighetsugyldig materiale ved import, krever verifiserte kilder med rådata før publisering og holder tilbake restriksjonsmateriale ved eksport (docs/runbooks/WPEX4_EXPERT_VERIFICATION.md).
 *  - PUBLISERING: konstitusjonen verifiseres ferskt, og godkjenningen forbrukes av MC-7s egne deler (se `expert-registry-wiring.ts`); ingen HTTP-rute, ingen modellverktøy og ingen jobb kan publisere.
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

/** Det enheten skal signere for en publisering: forespørselen (hashene og policyversjonen) og parametrene digesten tas over. Dette er ikke en godkjenning og gir ingen rettighet. */
export type SigningRequest = ApprovalRequestV2 & { readonly parameters: Readonly<Record<string, JsonValue>> };
export type SigningRequestResult = { readonly ok: true; readonly request: SigningRequest } | { readonly ok: false; readonly code: string };

/** Del b: portene bak eval-evidens og publisering. Produksjonen bygger dem i `expert-registry-wiring.ts`; det finnes ingen standard her (en manglende port er en kompileringsfeil). */
export interface ExpertRegistryPorts {
  readonly constitution: ConstitutionGatePort;
  readonly models: ModelCatalogPort;
  readonly authority: PublicationAuthorityPort;
  /** Samme policy, fakta og parametre som `authority` verifiserer mot. */
  signingRequest(publication: PublicationRequest): Promise<SigningRequestResult>;
  /** WP-EX4: portene verifikasjonen bruker når `JARVIS_EXPERT_VERIFY` er på (for denne tenanten). */
  verification(tenant_id: string): Exclude<RegistryVerification, "off">;
}

export interface ExpertRegistryContext {
  /** Den konfigurerte eieren: aktøren i revisjon og på radene. */
  readonly owner: { readonly owner_person_id: string };
  /** RUNTIME-pool (NOSUPERUSER, NOBYPASSRLS): aldri admin. */
  readonly pool: pg.Pool;
  /** Miljøet CLI-en leser flagget fra (`process.env` i prosessen). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: RegistryClock;
  readonly ports: ExpertRegistryPorts;
  readonly io: ExpertRegistryIo;
  /** Leser en vanlig fil på høyst `maxBytes` byte (kaster ellers). */
  readFile(path: string, maxBytes: number): string;
  /** Leser stdin med et hardt tak (kaster ved overskridelse). */
  readStdin(maxBytes: number): Promise<string>;
  /** Oppretter en NY fil eksklusivt (kaster hvis stien finnes). */
  openNewFile(path: string): NewFileHandle;
}

export class ExpertRegistryUsageError extends Error {}

export type ExpertRegistryCommand = "status" | "list" | "show" | "verify" | "import" | "export" | "eval-register" | "request-publish" | "publish" | "record-check" | "recall" | "route";

const COMMANDS: readonly ExpertRegistryCommand[] = ["status", "list", "show", "verify", "import", "export", "eval-register", "request-publish", "publish", "record-check", "recall", "route"];
/** Kommandoene som skriver, utleverer med revisjonsrad eller forbereder en publisering: nektes HELT når flagget er av (også som dry-run). `recall` er BEVISST utenfor: en ren innstramming må virke også når registeret er slått av. */
const WRITING: ReadonlySet<ExpertRegistryCommand> = new Set<ExpertRegistryCommand>(["import", "export", "eval-register", "request-publish", "publish", "record-check"]);
/** WP-EX4: kommandoene verifikasjonen gjelder (flaggets verdi må være gyldig før de kjøres). */
const VERIFIES: ReadonlySet<ExpertRegistryCommand> = new Set<ExpertRegistryCommand>(["import", "export", "request-publish", "publish", "record-check"]);

/** Et utkast kan være pent formatert og dermed større enn sin kanoniske form; selve pakketaket (`pack_too_large`) gjelder den kanoniske teksten. */
export const MAX_DRAFT_BYTES = 2 * MAX_PACK_BYTES;
export const MAX_QUARANTINE_BYTES = 4_194_304;
export const MAX_QUARANTINE_SOURCES = 10;
/** WP-EX4: publisering med verifikasjon krever rådata for HVER kilde, så taket er registerets tak på kilder per pakke (testet likt), med et samlet byte-tak. */
export const MAX_PUBLISH_QUARANTINE_SOURCES = 2000;
export const MAX_QUARANTINE_TOTAL_BYTES = 33_554_432;
/** Et eval-dossier (registeret lagrer høyst 1 MiB kanonisk konvolutt) og en signert godkjenning. */
export const MAX_SUBMISSION_BYTES = 4_194_304;
export const MAX_APPROVAL_BYTES = 65_536;
/** Konvolutten med råkilder og godkjenning på stdin: råteksten kan bli dobbelt så stor som JSON (escaping). */
const MAX_BUNDLE_BYTES = 2 * MAX_QUARANTINE_TOTAL_BYTES + MAX_APPROVAL_BYTES;
export const MAX_ROUTE_VALUES = 20;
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
  export: { flags: ["tenant", "version", "out", "audience", "confirm"], required: ["tenant", "version"], switches: ["stdout"] },
  "eval-register": { flags: ["tenant", "version", "file", "confirm"], required: ["tenant", "version"], switches: ["stdin"] },
  "request-publish": { flags: ["tenant", "version", "out"], required: ["tenant", "version"], switches: ["stdout", "bundle-stdin"], repeatable: ["quarantine"] },
  publish: { flags: ["tenant", "version", "approval-file", "confirm"], required: ["tenant", "version"], switches: ["approval-stdin", "bundle-stdin"], repeatable: ["quarantine"] },
  "record-check": { flags: ["tenant", "version", "outcome", "confirm"], required: ["tenant", "version", "outcome"] },
  recall: { flags: ["tenant", "version", "reason", "confirm"], required: ["tenant", "version", "reason"] },
  route: { flags: ["tenant", "person", "risk-class", "output-scope"], required: ["tenant", "risk-class"], repeatable: ["domain", "jurisdiction"] }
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
  readonly approvalFile: string | null;
  readonly approvalStdin: boolean;
  /** WP-EX4: råkildene (og ved publisering godkjenningen) i én konvolutt på stdin. */
  readonly bundleStdin: boolean;
  readonly outcome: string | null;
  readonly reason: string | null;
  readonly person: string | null;
  readonly riskClass: (typeof RISK_CLASSES)[number] | null;
  readonly outputScope: PackScope | null;
  readonly domains: readonly string[];
  readonly jurisdictions: readonly string[];
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const VERSION_PATTERN = /^exv1_[a-f0-9]{64}$/;
const EXPERT_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const QUARANTINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const PERSON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
/** Kun en grov form for rute-verdiene (ruteren validerer dem strengt og nekter ugyldige lukket). */
const ROUTE_VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const NUL = String.fromCharCode(0);

const usage = (message: string): ExpertRegistryUsageError => new ExpertRegistryUsageError(message);

function assertPath(flag: string, value: string): void {
  if (value.length === 0 || value.length > MAX_PATH_CHARS || value.includes(NUL)) throw usage(`${flag} må være en sti på 1-${MAX_PATH_CHARS} tegn uten nulltegn`);
}

function parseQuarantine(entries: readonly string[], max: number): Array<{ source_id: string; path: string }> {
  if (entries.length > max) throw usage(`høyst ${max} --quarantine`);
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
  const repeated = new Map<string, string[]>();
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
    if (isRepeatable) repeated.set(key, [...(repeated.get(key) ?? []), value]);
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
  if ((name === "import" || name === "eval-register") && stdin === (file !== null)) throw usage("oppgi NØYAKTIG én av --file <sti> og --stdin");
  if ((name === "export" || name === "request-publish") && stdout === (out !== null)) throw usage("oppgi NØYAKTIG én av --out <sti> og --stdout");
  const approvalFile = values.get("approval-file") ?? null;
  if (approvalFile !== null) assertPath("--approval-file", approvalFile);
  const approvalStdin = switches.has("approval-stdin");
  const bundleStdin = switches.has("bundle-stdin");
  if (name === "publish" && [approvalStdin, approvalFile !== null, bundleStdin].filter(Boolean).length !== 1) throw usage("oppgi NØYAKTIG én av --approval-file <sti>, --approval-stdin og --bundle-stdin");
  const quarantine = parseQuarantine(repeated.get("quarantine") ?? [], name === "import" ? MAX_QUARANTINE_SOURCES : MAX_PUBLISH_QUARANTINE_SOURCES);
  if (bundleStdin && quarantine.length > 0) throw usage("--bundle-stdin kan ikke kombineres med --quarantine (råkildene ligger i konvolutten)");
  const audienceRaw = values.get("audience") ?? null;
  if (audienceRaw !== null && !isPackScope(audienceRaw)) throw usage(`--audience må være en av ${PACK_SCOPES.join(", ")}`);
  const outcome = values.get("outcome") ?? null;
  if (outcome !== null && !(FRESHNESS_OUTCOMES as readonly string[]).includes(outcome)) throw usage(`--outcome må være en av ${FRESHNESS_OUTCOMES.join(", ")}`);
  const reason = values.get("reason") ?? null;
  if (reason !== null && !(RECALL_REASONS as readonly string[]).includes(reason)) throw usage(`--reason må være en av ${RECALL_REASONS.join(", ")}`);
  const person = values.get("person") ?? null;
  if (person !== null && !PERSON_PATTERN.test(person)) throw usage("--person må være en person-id (a-z, A-Z, 0-9, punktum, bindestrek og understrek; høyst 96 tegn)");
  const riskRaw = values.get("risk-class") ?? null;
  const riskClass = riskRaw === null ? null : RISK_CLASSES.find((r) => r === riskRaw) ?? null;
  if (riskRaw !== null && riskClass === null) throw usage(`--risk-class må være en av ${RISK_CLASSES.join(", ")}`);
  const scopeRaw = values.get("output-scope") ?? null;
  if (scopeRaw !== null && !isPackScope(scopeRaw)) throw usage(`--output-scope må være en av ${PACK_SCOPES.join(", ")}`);
  const routeValues = (flag: "domain" | "jurisdiction"): string[] => {
    const list = repeated.get(flag) ?? [];
    if (list.length > MAX_ROUTE_VALUES) throw usage(`høyst ${MAX_ROUTE_VALUES} --${flag}`);
    if (list.some((value) => !ROUTE_VALUE_PATTERN.test(value))) throw usage(`--${flag} må være en kort verdi av bokstaver, tall, punktum, bindestrek og understrek`);
    return list;
  };
  const confirm = values.get("confirm") ?? null;
  if (confirm !== null && confirm !== tenant) throw usage(`--confirm må være NØYAKTIG tenant-id-en (${tenant})`);
  return {
    command: name, tenant, version, expert, file, stdin, quarantine, out, stdout, audience: audienceRaw, confirm,
    approvalFile, approvalStdin, bundleStdin, outcome, reason, person, riskClass, outputScope: scopeRaw, domains: routeValues("domain"), jurisdictions: routeValues("jurisdiction")
  };
}

const USAGE = `bruk: expert-registry-main.ts <${COMMANDS.join("|")}> --tenant <id> ... (skrivende kommandoer krever ${EXPERTISE_FLAG_NAME}=true (recall virker uansett) og, unntatt request-publish, er en dry-run uten --confirm <tenant-id>; se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md)`;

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

/** Verifikasjonens funn ved bruk (flagget PÅ): kun regelnavn fra den lukkede listen og antall. */
function describeUseVerification(verification: ExportResult["verification"]): string[] {
  if (verification === null) return [];
  const warnings = Object.keys(verification.warnings).sort().map((rule) => `${rule}=${verification.warnings[rule] ?? 0}`);
  if (verification.withheld_rules.length === 0 && warnings.length === 0) return ["  verifikasjonen: ingen regler slo til og ingen bruksadvarsler"];
  return [
    ...(verification.withheld_rules.length === 0 ? [] : [`  holdt tilbake av verifikasjonen etter regel: ${verification.withheld_rules.join(", ")}`]),
    ...(warnings.length === 0 ? [] : [`  bruksadvarsler: ${warnings.join(" ")}`])
  ];
}

/** Hva filteret utelot, KUN som tellere per type (id-er kan avsløre at en kilde finnes, og vises aldri). */
export function describeExport(result: Pick<ExportResult, "version_id" | "state" | "pack" | "excluded"> & { readonly verification?: ExportResult["verification"] }): string[] {
  const kinds = new Map<string, number>();
  for (const item of result.excluded) kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1);
  const byKind = [...kinds.keys()].sort().map((kind) => `${kind}=${kinds.get(kind) ?? 0}`).join(" ");
  const verification = result.verification ?? null;
  const filter = verification === null ? "rettighetsfilteret" : "rettighetsfilteret og verifikasjonen";
  const hidden = verification === null ? "hvilke og hvorfor vises aldri her" : "hvilke vises aldri her";
  return [
    `  versjon: ${result.version_id}   tilstand: ${result.state}`,
    `  tas med: claims=${result.pack?.claims.length ?? 0} kilder=${result.pack?.sources.length ?? 0}`,
    `  utelatt av ${filter}: ${result.excluded.length === 0 ? "ingenting" : `${result.excluded.length} (${byKind}); ${hidden}`}`,
    ...describeUseVerification(verification)
  ];
}

export function describeEvalPlan(plan: EvalPlan): string[] {
  return [
    `  ekspert: ${plan.expert_id}   versjon: ${plan.version_id}   risikoklasse: ${plan.risk_class}`,
    `  dossier: ${plan.eval_id}   avtrykk: ${plan.envelope_digest}`,
    `  suiter: ${plan.suite_count}   oppgaver: ${plan.task_count}`,
    `  eval-port: ${plan.gate_ok ? "bestått" : `IKKE bestått (publisering nektes): ${plan.gate_codes.join(", ")}`}`
  ];
}

export function describePublication(plan: PublicationPlan): string[] {
  const lines = [
    `  ekspert: ${plan.expert_id}   versjon: ${plan.version_id}   målscope: ${plan.target_scope}`,
    `  domene: ${plan.domain}`,
    `  DOMENEFAMILIE: ${plan.family ?? "uklassifisert"}   RISIKOKLASSE: ${plan.risk_class} (erklært av pakkens forfatter; registeret vurderer den ikke)`
  ];
  if (plan.professional_family && plan.risk_class !== "high") {
    lines.push(`  ADVARSEL: fagpersonkravet gjelder kun risikoklasse high. Familien er ${plan.family ?? "-"}, men pakken er erklært ${plan.risk_class}, så ingen fagperson er krevd. Sjekk klassen før du signerer.`);
  }
  if (plan.newer_recalled.length > 0) {
    const shown = plan.newer_recalled.slice(0, 3).join(", ");
    const more = plan.newer_recalled.length > 3 ? ` og ${plan.newer_recalled.length - 3} til` : "";
    lines.push(`  ADVARSEL: denne versjonen er ELDRE enn tilbakekalt versjon av samme ekspert (${shown}${more}). Publiseres den, er det den ELDRE versjonen ruteren bruker.`);
  }
  if (plan.newer_published !== null) {
    lines.push(`  ADVARSEL: denne versjonen er ELDRE enn den publiserte versjonen av samme ekspert (${plan.newer_published}). Publiseres den, bytter ruteren til den ELDRE versjonen.`);
  }
  lines.push(`  dossier-avtrykk: ${plan.dossier_digest}`, `  konstitusjon: versjon ${plan.constitution_version}   avtrykk: ${plan.constitution_digest}`);
  return lines;
}

export function describeRecall(result: Extract<RecallVersionResult, { outcome: "recalled" | "would_recall" }>): string[] {
  return [
    `  ekspert: ${result.expert_id}   versjon: ${result.version_id}   årsak: ${result.reason}`,
    `  berørte bruk: ${result.impact_count}   anbefalte gjennomganger: ${result.review_tasks}   planavtrykk: ${result.plan_digest}`,
    ...result.warnings.map((warning) => `  varsel: ${warning}`)
  ];
}

/** Ruterens valg for en person: KUN id-er og avslagskoder (aldri pakketekst, aldri kildenavn). */
export function describeRoute(decision: RoutePreview): string[] {
  const lines: string[] = [];
  if (decision.refusal !== null) lines.push(`  oppgaven nektes: ${decision.refusal}`);
  lines.push(`  valgt: ${decision.selected.length}`);
  for (const s of decision.selected) {
    lines.push(`    ${s.expert_id}  ${s.version_id}   domene: ${s.domain}   scope: ${s.scope_kind}   risiko: ${s.risk_class}${s.visible_warnings.length === 0 ? "" : `   varsler: ${s.visible_warnings.join(",")}`}`);
  }
  lines.push(`  avvist: ${decision.rejected.length}`);
  for (const r of decision.rejected) lines.push(`    ${r.expert_id}  ${r.version_id}   primær: ${r.primary}   koder: ${r.codes.join(",")}`);
  if (decision.uncovered_domains.length > 0) lines.push(`  udekkede domener: ${decision.uncovered_domains.join(", ")}`);
  if (decision.uncovered_jurisdictions.length > 0) lines.push(`  udekkede jurisdiksjoner: ${decision.uncovered_jurisdictions.join(", ")}`);
  for (const d of decision.dropped) lines.push(`  utelatt fra katalogen: ${d.expert_id} (${d.reason})`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Feil
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const HINTS: Readonly<Record<string, string>> = {
  expertise_disabled: `${EXPERTISE_FLAG_NAME} er av: skrivende kommandoer er avslått (også som dry-run; recall virker uansett). Ingenting er lest eller skrevet i databasen.`,
  anchor_unverified: "revisjonsankeret kunne ikke leses tilbake slik det ble skrevet, så ingenting er publisert eller registrert som verifisert (meld dette; en publisering krever en ny godkjenning)",
  dossier_invalid: "eval-dossieret er ugyldig (detaljen etter kolonet navngir feltet eller årsaken)",
  dossier_missing: "det finnes ikke noe eval-dossier for versjonen: kjør eval-register først",
  dossier_version_mismatch: "dossieret gjelder en annen versjon",
  task_content_mismatch: "innholdshashene per oppgave stemmer ikke med suitene i dossieret",
  ref_unresolvable: "en referanse i dossieret kan ikke bevises (user:-referanser må ha medlemskap i tenanten; professional: er eier-attestert; alt annet avvises)",
  model_unregistered: "et modellfelt i dossieret står ikke i modellkatalogen (CLI-en bruker kodestandardens katalog; JARVIS_MODEL_CATALOG videresendes ikke til migrate-tjenesten)",
  suite_chain_dropped: "en tidligere akseptert eval-suite mangler i dossieret",
  suite_chain_mismatch: "previous_accepted i dossieret stemmer ikke med registerets egen suite-kjede",
  suite_chain_missing: "en suite med versjon over 1 krever en akseptert forgjenger i registeret",
  suite_version_regressed: "suite-versjonen går ned mot den aksepterte",
  suite_content_changed: "oppgaveinnholdet er endret uten ny suite-versjon",
  constitution_not_verified: "konstitusjonen er ikke verifisert (signatur, festet nøkkel eller versjonsterskel): publisering er stengt til eieren har signert den (docs/runbooks/EV0_CONSTITUTION_SIGNING.md)",
  target_scope_mismatch: "målscopet må være pakkens eget scope (utvidelse er en ny pakkeversjon)",
  publication_rejected: "pakken består ikke publiseringsreglene (detaljen navngir den første regelen; alle er revisjonsført)",
  eval_gate_failed: "eval-porten er ikke bestått (detaljen navngir den første bruddkoden)",
  domain_unclassified: "høyrisiko-domenet står ikke i den lukkede fagfamiliekatalogen",
  professional_review_required: "høy risiko i jus, skatt eller medisin krever en godkjent, uavhengig fagpersonvurdering (reviewer_kind professional) som også er den nyeste",
  approval_nonce_unsupported: "godkjenningens nonce eller enhets-id har en form databasen ikke kan lagre: signer en ny (bokstav eller siffer først)",
  authority_denied: "autoritetsporten avviste godkjenningen (detaljen navngir den lukkede årsaken)",
  verification_rejected: "verifikasjonen av kilder, rettigheter og injeksjon avviste pakken (detaljen navngir den første regelen; et avslag som ikke er tørrkjøring revisjonsføres; se docs/runbooks/WPEX4_EXPERT_VERIFICATION.md)",
  verification_unavailable: "verifikasjonen er på, men kunne ikke kjøres: ingenting er publisert, registrert eller utlevert",
  injection_review_rejected: "modellkontrollen flagget innhold i pakken (kun antallet er revisjonsført, aldri teksten)",
  injection_review_unavailable: "modellkontrollen er konfigurert, men ga ikke et gyldig og uavhengig svar (detaljen navngir utfallet): godkjenningen er ikke forbrukt",
  already_published: "versjonen er allerede publisert",
  concurrent_write: "noe endret seg underveis; er godkjenningen allerede forbrukt, må en ny signeres (kjør request-publish på nytt)",
  approval_replayed: "godkjenningen er allerede brukt: signer en ny",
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
  const verifyFlag = parseExpertVerifyFlag(ctx.env);
  if (verifyFlag === "invalid" && VERIFIES.has(args.command)) {
    io.err(`${EXPERT_VERIFY_FLAG_NAME} har en ugyldig verdi: kun «on» (på) eller usatt, tom eller «off» (av) er gyldig. Ingenting er lest eller skrevet.`);
    return 2;
  }
  if (verifyFlag !== "on" && (args.command === "publish" || args.command === "request-publish") && (args.quarantine.length > 0 || args.bundleStdin)) {
    io.err(`${args.bundleStdin ? "--bundle-stdin" : "--quarantine"} brukes ved ${args.command} kun når ${EXPERT_VERIFY_FLAG_NAME}=on (verifikasjonen er av): ingenting er lest eller skrevet.`);
    return 2;
  }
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
      case "eval-register": return await evalRegisterCommand(ctx, read, args);
      case "request-publish": return await requestPublishCommand(ctx, read, args);
      case "publish": return await publishCommand(ctx, read, args);
      case "record-check": return await recordCheckCommand(ctx, read, args);
      case "recall": return await recallCommand(ctx, read, args);
      case "route": return await routeCommand(ctx, read, args, on);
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
  const verify = parseExpertVerifyFlag(ctx.env);
  if (verify !== "off") io.out(verify === "on" ? `${EXPERT_VERIFY_FLAG_NAME}: på (verifikasjon ved import, publisering, ferskhetskontroll og eksport)` : `${EXPERT_VERIFY_FLAG_NAME}: UGYLDIG verdi (import, export, request-publish, publish og record-check nektes)`);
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
  const writing = [...WRITING].join(", ");
  io.out(on ? `  skrivende kommandoer (${writing}): tillatt` : `  skrivende kommandoer (${writing}): avslått (${EXPERTISE_FLAG_NAME} er av); recall (tilbakekalling) virker uansett`);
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
    const verified = result.code === "verification_rejected";
    const recorded = verified && !confirmed ? "tørrkjøringen er ikke revisjonsført" : `hendelsen er revisjonsført (${verified ? "regelnavn og feltstier" : "kun tellere"}, aldri teksten)`;
    if (result.security_event) io.err(`  INJEKSJONSFUNN: utkastet inneholdt mønstre som ligner instruksjoner til en modell; ${recorded}.`);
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

/** Leser karantenekildene til håndtak FØR databasen: feil gir exit 2 og innholdet gjengis aldri. */
function readQuarantine(ctx: ExpertRegistryContext, args: ExpertRegistryArgs): { readonly ok: true; readonly value: QuarantinedText[] } | { readonly ok: false; readonly code: number } {
  const { io } = ctx;
  const value: QuarantinedText[] = [];
  const capped = parseExpertVerifyFlag(ctx.env) === "on";
  let total = 0;
  for (const entry of args.quarantine) {
    let raw: string;
    try {
      raw = ctx.readFile(entry.path, MAX_QUARANTINE_BYTES);
    } catch (error) {
      if (isNotUtf8(error)) return { ok: false, code: rejectInput(io, "quarantine_not_utf8", `karantenekilden ${entry.source_id} er ikke gyldig UTF-8 tekst: lagre den som UTF-8 og prøv igjen`) };
      io.err(`kunne ikke lese karantenekilden ${entry.source_id} (finnes filen, er den en vanlig fil, og er den høyst ${MAX_QUARANTINE_BYTES} byte?)`);
      return { ok: false, code: 2 };
    }
    total += Buffer.byteLength(raw, "utf8");
    if (capped && total > MAX_QUARANTINE_TOTAL_BYTES) return { ok: false, code: rejectInput(io, "quarantine_too_large", `karantenekildene er til sammen for store (høyst ${MAX_QUARANTINE_TOTAL_BYTES} byte)`) };
    value.push(quarantineRawText(entry.source_id, raw));
  }
  return { ok: true, value };
}

const recordOf = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
/** Enslige surrogater (ikke gyldig Unicode): ville blitt erstattet stille ved UTF-8-koding, så sjekksummen aldri kunne stemme. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * WP-EX4: råkildene (og ved publisering godkjenningen) i ÉN konvolutt på stdin, så ingen fil trengs i containeren: `{"captures":{<kilde-id>:<tekst>},"approval":{...}}`. Ubetrodd input: alt annet enn
 * nøyaktig formen avvises, med samme grenser som filvarianten, og innholdet gjengis aldri.
 */
async function readBundle(
  ctx: ExpertRegistryContext, withApproval: boolean
): Promise<{ readonly ok: true; readonly value: QuarantinedText[]; readonly approval: unknown } | { readonly ok: false; readonly code: number }> {
  const { io } = ctx;
  const invalid = (hint: string, detail = "bundle_invalid"): { readonly ok: false; readonly code: number } => ({ ok: false, code: rejectInput(io, detail, hint) });
  let text: string;
  try {
    text = await ctx.readStdin(MAX_BUNDLE_BYTES);
  } catch (error) {
    if (isNotUtf8(error)) return invalid("konvolutten er ikke gyldig UTF-8 tekst", "bundle_not_utf8");
    io.err(`kunne ikke lese konvolutten fra stdin (høyst ${MAX_BUNDLE_BYTES} byte)`);
    return { ok: false, code: 2 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return invalid("konvolutten er ikke gyldig JSON");
  }
  const envelope = recordOf(parsed);
  const fields = withApproval ? ["approval", "captures"] : ["captures"];
  if (envelope === null || Object.keys(envelope).sort().join() !== fields.join()) return invalid(`konvolutten må være et JSON-objekt med nøyaktig ${fields.map((f) => `«${f}»`).join(" og ")}`);
  const captures = recordOf(envelope["captures"]);
  if (captures === null) return invalid("«captures» må være et objekt fra kilde-id til råtekst");
  const entries = Object.entries(captures);
  if (entries.length > MAX_PUBLISH_QUARANTINE_SOURCES) return invalid(`høyst ${MAX_PUBLISH_QUARANTINE_SOURCES} råkilder`);
  const value: QuarantinedText[] = [];
  let total = 0;
  for (const [sourceId, raw] of entries) {
    if (!QUARANTINE_ID_PATTERN.test(sourceId)) return invalid("«captures»: kilde-id må være a-z, A-Z, 0-9, punktum, bindestrek og understrek (1-96 tegn)");
    if (typeof raw !== "string" || LONE_SURROGATE.test(raw)) return invalid("«captures»: hver verdi må være en gyldig tekst");
    const bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > MAX_QUARANTINE_BYTES) return invalid(`hver råkilde er høyst ${MAX_QUARANTINE_BYTES} byte`);
    total += bytes;
    if (total > MAX_QUARANTINE_TOTAL_BYTES) return invalid(`råkildene er til sammen for store (høyst ${MAX_QUARANTINE_TOTAL_BYTES} byte)`, "quarantine_too_large");
    value.push(quarantineRawText(sourceId, raw));
  }
  const approval = envelope["approval"];
  if (withApproval && Buffer.byteLength(JSON.stringify(approval), "utf8") > MAX_APPROVAL_BYTES) return invalid(`godkjenningen er høyst ${MAX_APPROVAL_BYTES} byte`);
  return { ok: true, value, approval };
}

/** WP-EX4: `"off"` når flagget er av, ellers de ekte portene for tenanten. En ugyldig verdi er allerede avvist. */
const verificationOf = (ctx: ExpertRegistryContext, tenant: string): RegistryVerification => (parseExpertVerifyFlag(ctx.env) === "on" ? ctx.ports.verification(tenant) : "off");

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
  const captured = readQuarantine(ctx, args);
  if (!captured.ok) return captured.code;
  const quarantined = captured.value;
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await registerVersion(
    { pool: ctx.pool, scopes: new PgScopeResolver(ctx.pool), clock: ctx.clock, verification: verificationOf(ctx, args.tenant) },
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
    result = await exportVersion({ ...read, verification: verificationOf(ctx, args.tenant) }, args.tenant, args.version as string, { person_id: ctx.owner.owner_person_id, source: "cli" }, { dry_run: !confirmed, ...(args.audience === null ? {} : { audience_scope: args.audience }) });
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
    const filters = result.verification === null ? "rettighetsfilteret" : "rettighetsfilteret og verifikasjonen";
    say(`  Ingenting gjenstår etter ${filters}: ingenting er utlevert og ingen fil er opprettet (revisjonsraden viser 0 utlevert).`);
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

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Del b: eval-evidens, publisering, ferskhet, tilbakekalling og tørrvalg
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const actorOf = (ctx: ExpertRegistryContext): { readonly person_id: string; readonly source: string } => ({ person_id: ctx.owner.owner_person_id, source: "cli" });

/** Et lukket nekt: `avvist: <kode>[:<detalj>]` med hint (exit 3). Regelnavnene (lukket vokabular) skrives alle, også i tørrkjøring. */
function printDenied(io: ExpertRegistryIo, denied: { readonly code: string; readonly detail: string | null; readonly rules?: readonly string[] }): number {
  io.err(`avvist: ${closed(denied.code, denied.detail)}`);
  const hint = hintFor(denied.code, denied.detail);
  if (hint !== undefined) io.err(`  ${hint}`);
  if (denied.rules !== undefined) io.err(`  regler: ${denied.rules.join(", ")}`);
  return 3;
}

/** Leser en JSON-verdi fra fil eller stdin med hardt tak, FØR databasen: feil gir exit 2 og innholdet gjengis aldri. */
async function readJson(
  ctx: ExpertRegistryContext, source: { readonly file: string | null; readonly stdin: boolean }, maxBytes: number, detail: string, label: string
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: number }> {
  const { io } = ctx;
  let text: string;
  try {
    text = source.stdin ? await ctx.readStdin(maxBytes) : ctx.readFile(source.file as string, maxBytes);
  } catch (error) {
    if (isNotUtf8(error)) return { ok: false, code: rejectInput(io, `${detail}_not_utf8`, `${label} er ikke gyldig UTF-8 tekst: lagre den som UTF-8 og prøv igjen`) };
    io.err(`kunne ikke lese ${label} (finnes filen, er den en vanlig fil, og er den høyst ${maxBytes} byte?)`);
    return { ok: false, code: 2 };
  }
  try {
    return { ok: true, value: JSON.parse(stripBom(text)) as unknown };
  } catch {
    io.err(`${label} er ikke gyldig JSON`);
    return { ok: false, code: 2 };
  }
}

/** Stramming avbrytes aldri av et anker som ikke kan leses tilbake; da varsles det tydelig (selve overgangen gjelder). */
const ANCHOR_WARNING = "ADVARSEL: endringen er utført, men revisjonsankeret kunne ikke leses tilbake (sjekkpunktet utenfor registertabellene mangler). Meld dette; se revisjonsraden expertise.anchor_unverified.";

const publishDeps = (ctx: ExpertRegistryContext, tenant: string): PublishDeps => ({
  verification: verificationOf(ctx, tenant),
  pool: ctx.pool,
  scopes: new PgScopeResolver(ctx.pool),
  clock: ctx.clock,
  models: ctx.ports.models,
  constitution: ctx.ports.constitution,
  authority: ctx.ports.authority
});

async function evalRegisterCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  const input = await readJson(ctx, args, MAX_SUBMISSION_BYTES, "submission", "eval-dossieret");
  if (!input.ok) return input.code;
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await registerEvalDossier(
    { pool: ctx.pool, scopes: new PgScopeResolver(ctx.pool), clock: ctx.clock, models: ctx.ports.models },
    { tenant_id: args.tenant, version_id: args.version as string, submission: input.value, ...actorOf(ctx), dry_run: !confirmed }
  );
  if (!result.ok) return printDenied(io, result);
  io.out("");
  io.out(`Eval-dossier for ${args.tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  for (const line of describeEvalPlan(result.plan)) io.out(line);
  if (result.outcome === "would_register") io.out(`  DRY-RUN: ingenting er skrevet. Kjør igjen med --confirm ${args.tenant} for å registrere evidensen.`);
  else if (result.outcome === "registered") io.out("  Utført: dossieret er registrert. Revisjon: expertise.eval_registered.");
  else io.out("  Allerede registrert: samme dossier, ingenting er endret og ingenting er skrevet. Portvurderingen over er den LAGREDE (fra registreringen); et annet utfall krever en ny eval-kjøring.");
  io.out("");
  return 0;
}

async function requestPublishCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  // `--stdout`: stdout er KUN forespørselen; alle menneskelinjer går til stderr
  const say = args.stdout ? (line: string): void => io.err(line) : (line: string): void => io.out(line);
  const captured = args.bundleStdin ? await readBundle(ctx, false) : readQuarantine(ctx, args);
  if (!captured.ok) return captured.code;
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const prepared = await preparePublication(publishDeps(ctx, args.tenant), { tenant_id: args.tenant, version_id: args.version as string, ...(captured.value.length === 0 ? {} : { quarantined: captured.value }), ...actorOf(ctx) });
  if (!prepared.ok) return printDenied(io, prepared);
  const signing = await ctx.ports.signingRequest(prepared.publication);
  if (!signing.ok) return printDenied(io, { code: "authority_denied", detail: signing.code });
  const json = `${jsonTerminalSafe(JSON.stringify(signing.request, null, 2))}\n`;
  if (args.out !== null) {
    let file: NewFileHandle;
    try {
      file = ctx.openNewFile(args.out);
    } catch {
      io.err("kunne ikke opprette utfilen (finnes den allerede, eller mangler katalogen eller rettigheten?): skriver aldri over en fil");
      return 2;
    }
    try {
      file.write(json);
    } catch {
      file.abort();
      io.err("kunne ikke skrive utfilen");
      return 3;
    }
  } else {
    io.raw(json);
  }
  say("");
  say(`Publisering klargjort i ${args.tenant} (ingenting er skrevet i registeret, ingen godkjenning er gitt):`);
  for (const line of describePublication(prepared.plan)) say(line);
  say(`  policyversjon: ${signing.request.policy_version}   lengste levetid for godkjenningen: ${Math.floor(signing.request.max_ttl_ms / 1000)} s`);
  if (signing.request.distinct_device_required) say("  MERK: policyen krever en andre enhet. CLI-en har ingen andre-enhetskilde, så publisering vil bli avslått (PARTIAL).");
  say(`  Signer forespørselen på en registrert enhet, og kjør så: publish --tenant ${args.tenant} --version ${args.version as string} --approval-file <sti> --confirm ${args.tenant}`);
  say("");
  return 0;
}

async function publishCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  let approval: unknown;
  let quarantined: QuarantinedText[];
  if (args.bundleStdin) {
    const bundle = await readBundle(ctx, true);
    if (!bundle.ok) return bundle.code;
    approval = bundle.approval;
    quarantined = bundle.value;
  } else {
    const file = await readJson(ctx, { file: args.approvalFile, stdin: args.approvalStdin }, MAX_APPROVAL_BYTES, "approval", "godkjenningen");
    if (!file.ok) return file.code;
    const captured = readQuarantine(ctx, args);
    if (!captured.ok) return captured.code;
    approval = file.value;
    quarantined = captured.value;
  }
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await publishVersion(publishDeps(ctx, args.tenant), { tenant_id: args.tenant, version_id: args.version as string, approval, ...(quarantined.length === 0 ? {} : { quarantined }), ...actorOf(ctx), dry_run: !confirmed });
  if (!result.ok) return printDenied(io, result);
  io.out("");
  io.out(`Publisering i ${args.tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  for (const line of describePublication(result.plan)) io.out(line);
  if (result.outcome === "published") io.out(`  Utført: versjonen er publisert (overgang #${result.seq}). Revisjon: expertise.version_published.`);
  else io.out(`  DRY-RUN: reglene før autoritetsporten er bestått, men godkjenningen er IKKE kontrollert eller forbrukt og ingenting er skrevet. Kjør igjen med --confirm ${args.tenant}.`);
  io.out("  MERK: publisering gjør IKKE versjonen fersk. For høy risiko må en kontroll registreres (record-check --outcome verified) før ruteren bruker den.");
  io.out("");
  return 0;
}

async function recordCheckCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await recordFreshnessCheck(
    { pool: ctx.pool, clock: ctx.clock, verification: verificationOf(ctx, args.tenant) },
    { tenant_id: args.tenant, version_id: args.version as string, outcome: args.outcome as string, ...actorOf(ctx), dry_run: !confirmed }
  );
  if (!result.ok) return printDenied(io, result);
  io.out("");
  io.out(`Ferskhetskontroll i ${args.tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  io.out(`  ekspert: ${result.expert_id}   versjon: ${result.version_id}   utfall: ${result.freshness_outcome}`);
  io.out(confirmed ? "  Utført: kontrollen er registrert. Revisjon: expertise.freshness_recorded." : `  DRY-RUN: ingenting er skrevet. Kjør igjen med --confirm ${args.tenant} for å registrere kontrollen.`);
  if (result.anchor_unverified === true) io.err(ANCHOR_WARNING);
  io.out("");
  return 0;
}

async function recallCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs): Promise<number> {
  const { io } = ctx;
  const confirmed = args.confirm !== null;
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const result = await recallVersion({ pool: ctx.pool, clock: ctx.clock }, { tenant_id: args.tenant, version_id: args.version as string, reason: args.reason as string, ...actorOf(ctx), dry_run: !confirmed });
  if (!result.ok) return printDenied(io, result);
  io.out("");
  io.out(`Tilbakekalling i ${args.tenant}${confirmed ? "" : " (DRY-RUN)"}:`);
  if (result.outcome === "already_recalled") {
    io.out(`  ekspert: ${result.expert_id}   versjon: ${result.version_id}`);
    io.out("  Allerede tilbakekalt: ingenting er endret og ingenting er skrevet.");
  } else {
    for (const line of describeRecall(result)) io.out(line);
    io.out(confirmed ? "  Utført: versjonen er tilbakekalt for godt. Revisjon: expertise.version_recalled." : `  DRY-RUN: ingenting er skrevet. Tilbakekalling kan ikke angres. Kjør igjen med --confirm ${args.tenant}.`);
    if (result.anchor_unverified === true) io.err(ANCHOR_WARNING);
  }
  io.out("");
  return 0;
}

async function routeCommand(ctx: ExpertRegistryContext, read: RegistryReadDeps, args: ExpertRegistryArgs, on: boolean): Promise<number> {
  const { io } = ctx;
  io.out(flagLine(on));
  const blocked = await preflight(ctx, read, args.tenant);
  if (blocked !== null) return blocked;
  const person = args.person ?? ctx.owner.owner_person_id;
  const outputScope = args.outputScope ?? "private";
  const decision = await previewRoute(
    { ...read, scopes: new PgScopeResolver(ctx.pool) },
    // oppgave-id-en er en fast etikett (tørrvalget lagrer den ikke)
    { tenant_id: args.tenant, person_id: person, output_scope: outputScope, task: { task_id: "cli-route", domains: args.domains, jurisdictions: args.jurisdictions, risk_class: args.riskClass } }
  );
  io.out(`Tørrvalg i ${args.tenant} for ${person} (output-scope ${outputScope}, risiko ${args.riskClass as string}); ingenting skrives og ingen pakketekst vises:`);
  for (const line of describeRoute(decision)) io.out(line);
  return 0;
}
