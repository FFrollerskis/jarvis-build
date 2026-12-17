import { createHash } from "node:crypto";
import type pg from "pg";
import { writeAudit } from "../services/audit-writer.ts";
import { registerSignalDrain, type SignalDrainProc } from "../services/signal-drain.ts";
import { withTenantTransaction } from "../db/pool.ts";

/**
 * WP-MC8b (HF3 MC-8 del b, DA2): VALIDERING FØR RETUR for retrieval (defense in depth).
 *
 * RLS (tenant + memory space) er den primære isolasjonsgrensen. Denne hjelperen er det andre laget: hver rad en retrieval-tjeneste er i ferd med å
 * returnere sjekkes mot det KALLEREN faktisk er autorisert for (forespurt tenant, autoriserte memory spaces, eventuelt person) FØR den forlater tjenesten.
 * Svikter RLS/filteret likevel (feilkonfigurert rolle med BYPASSRLS, en ny spørring uten tenant-filter, en JOIN som lekker, en fremtidig cache),
 * feiler hjelperen LUKKET: raden FJERNES fra svaret (aldri returnert), og hendelsen rapporteres (strukturert feillogg uten innhold + revisjonsrad
 * `retrieval_isolation_violation` i den forespurte tenantens revisjonsstrøm).
 *
 * Egenskaper (alle bevist av `mc8b-retrieval-guard.test.ts` og mutantene):
 *  - ren og synkron: ingen I/O i valideringen; rapporteringen er separat og best-effort (en feilende sink gir aldri en lekkasje og kaster ikke inn i et legitimt kall; FORBEHOLD: et `console.error` som selv kaster, se punkt 5 i docstringen til `RetrievalGuard`);
 *  - fail-closed ved alt uklart: tom/ikke-streng forespurt tenant, rad uten tenant, rad uten space når space kreves, tom liste av autoriserte spaces;
 *  - STRENG likhet (ingen trimming, ingen case-folding, ingen Unicode-normalisering): to tenant-id-er som kun skiller seg i store/små bokstaver er to tenanter;
 *  - rapporten inneholder aldri radinnhold, aldri en fremmed tenant-id i klartekst (kun et kort fingeravtrykk), aldri spørringstekst;
 *  - ingen atferdsendring for legitime kall: en rad som tilhører forespurt tenant/space/person slippes gjennom UENDRET (samme objekt, samme rekkefølge).
 */

export type RetrievalViolationReason =
  /** Forespurt tenant er tom/ikke en streng: ingenting kan godkjennes. */
  | "scope_invalid"
  /** Raden bærer ingen tenant: kan ikke bevises å tilhøre forespurt tenant. */
  | "tenant_missing"
  /** Raden tilhører en ANNEN tenant enn den forespurte. */
  | "tenant_mismatch"
  /** Space kreves, men raden bærer ingen. */
  | "space_missing"
  /** Raden ligger i et memory space kallet ikke er autorisert for. */
  | "space_not_authorized"
  /** Raden bærer ingen person / en annen person enn den forespurte (kun for personscopede innganger). */
  | "person_mismatch";

export interface RetrievalScope {
  /** Navn i retrieval-registeret (`modul:Klasse.metode`), f.eks. `memory:MemoryRetriever.search`. */
  entry: string;
  /** Forespurt tenant (organisasjon). Tom/ikke-streng = alt avvises. */
  tenantId: string;
  /** Autoriserte memory spaces. Utelatt = ingen space-sjekk (kun tenant). Tom liste = ingenting er autorisert (alt avvises). */
  spaces?: readonly string[];
  /** Kreves satt: raden MÅ bære denne person-id-en (kun innganger som filtrerer på person). */
  person?: string;
  /** Kun merking av revisjonsraden (aldri en del av valideringen). */
  actorPersonId?: string;
  sessionId?: string;
  taskId?: string;
}

export interface RetrievalViolation {
  entry: string;
  reason: RetrievalViolationReason;
  /** 0-basert posisjon i resultatsettet validatoren fikk. Aldri innhold. */
  index: number;
  /** Første 12 hex av sha256 over den fremmede tenant-id-en: korrelasjon uten å lekke id-en. */
  foreign_tenant_fingerprint?: string;
  /** Rommet raden lå i (en kontrollert verdi fra skjemaet), ved `space_not_authorized`. */
  space?: string;
}

export interface RowAccessors<T> {
  tenantOf?: (row: T) => unknown;
  spaceOf?: (row: T) => unknown;
  personOf?: (row: T) => unknown;
}

export interface RetrievalCheck<T> {
  admitted: T[];
  violations: RetrievalViolation[];
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

function readField(row: unknown, name: string): unknown {
  if (row === null || typeof row !== "object") return undefined;
  return (row as Record<string, unknown>)[name];
}

/**
 * Den rene valideringen. `admitted` er de radene som BEVISELIG tilhører `scope`, i opprinnelig rekkefølge og som samme objekter; `violations` beskriver
 * hver rad som ble fjernet. Standardfeltene er `tenant_id`, `memory_space_id` ?? `space`, `person_id`; `accessors` overstyrer når et resultatsett har andre navn.
 */
export function validateRetrievedRows<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): RetrievalCheck<T> {
  const admitted: T[] = [];
  const violations: RetrievalViolation[] = [];
  const tenantOk = typeof scope.tenantId === "string" && scope.tenantId.length > 0;
  const spaces = scope.spaces === undefined ? undefined : new Set(scope.spaces);
  const personRequired = scope.person !== undefined;
  rows.forEach((row, index) => {
    const reject = (reason: RetrievalViolationReason, extra: Partial<RetrievalViolation> = {}): void => {
      violations.push({ entry: scope.entry, reason, index, ...extra });
    };
    if (!tenantOk) return reject("scope_invalid");
    const tenant = accessors.tenantOf ? accessors.tenantOf(row) : readField(row, "tenant_id");
    if (typeof tenant !== "string" || tenant.length === 0) return reject("tenant_missing");
    if (tenant !== scope.tenantId) return reject("tenant_mismatch", { foreign_tenant_fingerprint: fingerprint(tenant) });
    if (spaces !== undefined) {
      // Bærer raden BÅDE `memory_space_id` og `space`, må begge være autorisert (en rad med motstridende rom er mistenkelig, ikke «første treff vinner»).
      const found = accessors.spaceOf ? [accessors.spaceOf(row)] : [readField(row, "memory_space_id"), readField(row, "space")].filter((v) => v !== undefined);
      if (found.length === 0 || found.some((s) => typeof s !== "string" || s.length === 0)) return reject("space_missing");
      const unauthorized = (found as string[]).find((s) => !spaces.has(s));
      if (unauthorized !== undefined) return reject("space_not_authorized", { space: unauthorized.slice(0, 40) });
    }
    if (personRequired) {
      const person = accessors.personOf ? accessors.personOf(row) : readField(row, "person_id");
      if (typeof person !== "string" || person !== scope.person) return reject("person_mismatch");
    }
    admitted.push(row);
  });
  return { admitted, violations };
}

/** Mottaker av overtredelser. MÅ ikke kaste inn i det legitime kallet: `RetrievalGuard` fanger alle feil og logger kun en kode. */
export interface RetrievalViolationSink {
  report(scope: RetrievalScope, violations: readonly RetrievalViolation[], meta?: RetrievalReportMeta): void | Promise<void>;
}

/**
 * Hva slags rapport det er. `full` = brudd fra ETT kall (alle leddene samlet, enkeltradene i `violations`). `summary` = oppsummeringen som erstatter rapportene rate-grensen holdt tilbake i et vindu:
 * ingen enkeltrader, kun tellere og årsaker (`violations` er tom).
 */
export interface RetrievalReportMeta {
  kind: "full" | "summary";
  /** Kun `summary`: antall rapporter som ble holdt tilbake, antall overtredelser i dem, årsakene og vinduslengden. */
  suppressed_reports?: number;
  suppressed_violations?: number;
  suppressed_reasons?: Record<string, number>;
  window_ms?: number;
  /**
   * Kun `full`: konsolllinjen for denne rapporten er allerede skrevet synkront i `admit` (F3 a), og konsollsinken hopper over den. Revisjonssinken skriver alltid.
   * Settes aldri hvis det kom flere ledd i kallet ETTER linjen (da skrives den samlede linjen også: ingenting går tapt), og aldri på en oppsummering.
   */
  console_written?: boolean;
}

/**
 * Standardverdier for rapporteringen (F2): samling per kall, rate-grense per (organisasjon, inngang) per vindu og tak på utestående rapporter. Verdiene er konstanter, ikke konfigurasjon:
 * de bestemmer hvor mye en feilkonfigurert rolle kan skrive til revisjonssporet, og skal ikke kunne slås av.
 */
export const RETRIEVAL_REPORT_DEFAULTS = {
  /** Stille periode (ms) uten nye brudd for samme (organisasjon, inngang, sesjon, oppgave) før kallets rapport sendes: leddene i ett kall havner i én rapport. */
  coalesceMs: 100,
  /** Øvre ventetid (ms) fra første brudd i et kall til rapporten sendes, selv om nye ledd stadig kommer. */
  maxCoalesceMs: 2_000,
  /** Fulle rapporter per (organisasjon, inngang) per vindu; resten telles og føres som ÉN oppsummering. */
  maxFullReportsPerWindow: 5,
  /** Vindu (ms) for rate-grensen. */
  windowMs: 60_000,
  /** Tak på utestående rapporter (ikke ferdige). Overløp telles og blokkerer ikke en lesing (forbehold: et `console.error` som selv kaster, se punkt 5 i docstringen til `RetrievalGuard`). */
  maxPending: 64,
  /** Tak på antall enkeltovertredelser som holdes for ett kall (resten er telt i `violations`-telleren, ikke i rapporten). */
  maxViolationsPerCall: 1_000,
  /** HARDT tak på samtidige rate-vinduer (organisasjon x inngang). Er taket nådd, ryddes utløpte vinduer (høyst én gang per `evictIntervalMs`); finnes det fortsatt ingen plass, telles bruddet som overløp og hoppes over. */
  maxWindows: 1_024,
  /** Tak på samtidige samlede kall (F4). Nye (sesjon, oppgave)-nøkler over taket samles i ÉN delt overløpsbøtte per (organisasjon, inngang) uten sesjon/oppgave; den absolutte grensen er 2 x taket, over den droppes nye brudd (telt som overløp). */
  maxBuckets: 1_024,
  /** Opprydding av utløpte rate-vinduer kjøres aldri oftere enn dette (ms) når taket på vinduer er nådd, og aldri i den varme banen ellers (hvert vindu har sin egen timer). */
  evictIntervalMs: 1_000,
  /** Frist (ms) for nedstengingsdrainen (F3 b): lenger enn en normal revisjonsskriving, og kortere enn `docker stop` sin standardfrist (10 s) med god margin for de andre deltakerne. */
  shutdownDeadlineMs: 2_500
} as const;

/** `memory:MemoryRetriever.search#final` -> `memory:MemoryRetriever.search`: leddene i ett kall hører til samme inngang. */
const baseEntry = (entry: string): string => entry.split("#")[0] as string;

function summarize(violations: readonly RetrievalViolation[]): { count: number; reasons: Record<string, number>; foreign_tenant_fingerprints: string[]; legs?: string[] } {
  const reasons: Record<string, number> = {};
  const foreign = new Set<string>();
  const legs = new Set<string>();
  for (const v of violations) {
    reasons[v.reason] = (reasons[v.reason] ?? 0) + 1;
    if (v.foreign_tenant_fingerprint !== undefined) foreign.add(v.foreign_tenant_fingerprint);
    legs.add(v.entry);
  }
  return { count: violations.length, reasons, foreign_tenant_fingerprints: [...foreign].sort().slice(0, 10), ...(legs.size > 1 ? { legs: [...legs].sort().slice(0, 20) } : {}) };
}

/** Tellere for en oppsummering (kun koder og tall, aldri innhold). */
function summaryFields(meta: RetrievalReportMeta): Record<string, unknown> {
  return {
    suppressed_reports: meta.suppressed_reports ?? 0,
    suppressed_violations: meta.suppressed_violations ?? 0,
    reasons: meta.suppressed_reasons ?? {},
    ...(meta.window_ms !== undefined ? { window_ms: meta.window_ms } : {})
  };
}

/** Strukturert feillogg (kun koder, tellere og fingeravtrykk - aldri innhold). */
export const consoleViolationSink: RetrievalViolationSink = {
  report(scope, violations, meta) {
    if (meta?.console_written === true) return; // linjen ble skrevet synkront i `admit` (F3 a)
    const summary = meta?.kind === "summary";
    console.error(
      JSON.stringify({
        msg: summary ? "retrieval_isolation_violation_summary" : "retrieval_isolation_violation",
        entry: scope.entry,
        tenant_id: scope.tenantId,
        ...(scope.sessionId !== undefined ? { session_id: scope.sessionId } : {}),
        ...(scope.taskId !== undefined ? { task_id: scope.taskId } : {}),
        ...(summary ? summaryFields(meta as RetrievalReportMeta) : summarize(violations))
      })
    );
  }
};

/**
 * Revisjonsraden `retrieval_isolation_violation` (DENY) i den FORESPURTE tenantens revisjonsstrøm (egen, kort tenant-transaksjon: aldri inne i retrieval-transaksjonen).
 * `payload` har kun inngangsnavn, antall, årsakskoder og fremmede tenant-FINGERAVTRYKK. Sikkerhetshendelsesplanet (MC-13a) er DORMANT bak JARVIS_MC_SECEVENTS og har
 * ingen skrive-inngang herfra: å koble denne sinken dit er `PARTIAL`/oppfølging (runbook WPMC8B §known gaps).
 */
export function createAuditViolationSink(pool: pg.Pool): RetrievalViolationSink {
  return {
    async report(scope, violations, meta) {
      if (typeof scope.tenantId !== "string" || scope.tenantId.length === 0) return; // ingen tenant å skrive revisjon for: konsollsinken har allerede varslet
      const summary = meta?.kind === "summary";
      await withTenantTransaction(pool, scope.tenantId, async (client) => {
        await writeAudit(
          client,
          { tenant_id: scope.tenantId, person_id: scope.actorPersonId ?? "system", ...(scope.sessionId !== undefined ? { session_id: scope.sessionId } : {}) },
          {
            type: "retrieval_isolation_violation",
            decision: "DENY",
            reason: summary ? "report_rate_limited_summary" : "rows_dropped_before_return",
            ...(scope.taskId !== undefined ? { task_id: scope.taskId } : {}),
            payload: { entry: scope.entry, ...(summary ? { summary: true, count: meta?.suppressed_violations ?? 0, ...summaryFields(meta as RetrievalReportMeta) } : summarize(violations)) }
          }
        );
      });
    }
  };
}

export interface RetrievalGuardOptions {
  sink?: RetrievalViolationSink;
  /** Stille periode (ms) før et kalls samlede rapport sendes. Standard `RETRIEVAL_REPORT_DEFAULTS.coalesceMs`. */
  coalesceMs?: number;
  /** Øvre ventetid (ms) fra første brudd i et kall. */
  maxCoalesceMs?: number;
  /** Fulle rapporter per (organisasjon, inngang) per vindu (resten føres som én oppsummering). */
  maxFullReportsPerWindow?: number;
  /** Vindu (ms) for rate-grensen. */
  windowMs?: number;
  /** Tak på utestående rapporter; overløp telles (`overflowed`) og blokkerer ikke en lesing (forbehold: et `console.error` som selv kaster, se punkt 5 i docstringen til `RetrievalGuard`). */
  maxPending?: number;
  /** Klokke (ms) for vinduene; tester setter den. Standard `Date.now`. */
  now?: () => number;
  /** Tak på samtidige samlede kall (F4); se `RETRIEVAL_REPORT_DEFAULTS.maxBuckets`. */
  maxBuckets?: number;
  /** Hardt tak på samtidige rate-vinduer (F4); se `RETRIEVAL_REPORT_DEFAULTS.maxWindows`. */
  maxWindows?: number;
  /**
   * F3 (a): skriv den FØRSTE konsolllinjen per (organisasjon, inngang) og vindu SYNKRONT i `admit`, så en prosess som avsluttes rett etter bruddet likevel har et spor. Standard `true` uten egen sink
   * (konsollsinken), ellers `false` (en egen sink eier sin egen utskrift). `forPool` setter `true`: konsollen skrives synkront, revisjonsraden forblir samlet og asynkron.
   */
  syncConsoleLine?: boolean;
  /**
   * F3 (b): prosessen vakten melder seg på (LAZY, ved det første bruddet) for den felles nedstengingsdrainen. Utelatt = vakten melder seg aldri på (standardvakt, egen sink, tester).
   * `forPool` setter `process`; tester setter en falsk prosess.
   */
  shutdownProc?: SignalDrainProc;
}

/** Brudd samlet for ÉTT kall (alle ledd) til rapporten sendes. */
interface CallBucket {
  scope: RetrievalScope;
  violations: RetrievalViolation[];
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** F3 (a): den første konsolllinjen og plassen i vinduet ble tatt synkront da kallet startet. */
  reserved: boolean;
  /** Antall overtredelser linjen over dekket (flere ledd etter linjen gir en samlet linje ved sending). */
  syncCount: number;
}

/** Rate-vindu for én (organisasjon, inngang). */
interface ReportWindow {
  start: number;
  full: number;
  suppressedReports: number;
  suppressedViolations: number;
  reasons: Record<string, number>;
  scope: RetrievalScope;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** F3 (a): vinduets første konsolllinje er skrevet (synkront). */
  lineWritten: boolean;
}

const NUL = String.fromCharCode(0);

/** Hvorfor en rapport ikke ble startet (F4): taket på utestående rapporter, på samtidige samlinger eller på samtidige rate-vinduer. Alltid en kode, aldri innhold. */
type OverflowCode = "pending_cap_reached" | "bucket_cap_reached" | "window_cap_reached";

/** Vindu for overløpslogging (F5): første linje per kode, og én oppsummering med antallet når vinduet utløper. Vaktens eget (ikke per organisasjon): overløp er en tilstand i vakten, ikke en organisasjons data. */
interface OverflowWindow {
  start: number;
  total: number;
  byCode: Partial<Record<OverflowCode, number>>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Tjenestenes inngang: `admit(rows, scope)` returnerer KUN de beviselig tilhørende radene og rapporterer resten. Rapporteringen er best-effort og strupet (F2):
 *  1. SAMLING PER KALL: brudd fra leddene i ett kall (samme organisasjon, inngang uten `#ledd`, sesjon og oppgave) holdes til kallet er stille (`coalesceMs`) eller `flushCalls()`/`drain()`, og sendes som ÉN rapport.
 *  2. RATE-GRENSE: per (organisasjon, inngang) per vindu føres de første `maxFullReportsPerWindow` rapportene fullt ut (det FØRSTE bruddet i et vindu alltid); resten telles og føres som ÉN oppsummering
 *     når vinduet utløper (eller ved `drain()`), uten enkeltrader.
 *  3. TAK (hard grense på minne og opprydding, F4): høyst `maxPending` utestående rapporter, `maxBuckets` samlede kall (nye nøkler over taket samles i én delt overløpsbøtte per (organisasjon, inngang) uten sesjon/oppgave;
 *     2 x taket er den absolutte grensen) og `maxWindows` rate-vinduer (et nytt vindu over taket hoppes over). Overløp telles (`overflowed`) og logges som koder: ÉN første linje per (vindu, kode) og ÉN oppsummering med antallet
 *     når vinduet utløper (F5). Ingenting av dette endrer svaret eller blokkerer en lesing (forbehold: punkt 5).
 *  4. INGEN RAPPORT GÅR TAPT VED AVSLUTNING (F3): (a) den FØRSTE konsolllinjen per (organisasjon, inngang) og vindu skrives synkront i `admit` (kun id-er og koder; revisjonsraden forblir samlet og asynkron),
 *     og (b) en vakt fra `forPool` melder seg (LAZY ved det første bruddet, ÉN gang per prosess) på den felles nedstengingsdrainen (`registerSignalDrain`), så ventende revisjonsrader og oppsummeringer skrives ved SIGTERM/SIGINT.
 *     `process.exit` uten signal gir ingen drain: da er den synkrone linjen sporet (revisjonsraden er best-effort).
 *  5. FORBEHOLD (kjent, DEFERRED til hygienepakken): rapporteringen kaster ikke selv, men en konsoll som selv kaster er bare vaktet tre steder: den synkrone første linjen (`writeFirstLine`), nedstengingsregistreringen og selve sinkkallet i `dispatch`.
 *     De andre `console.error`-kallene (overløpslinjene i `noteOverflow`/`endOverflowWindow`, og feillogglinjen for en sink som feiler, i `dispatch`) er uvaktet. Et `console.error` som kaster (en overstyrt eller feilende konsoll;
 *     en vanlig Node-konsoll svelger strømfeil) kan derfor kaste ut av `admit` (når taket på samlinger eller rate-vinduer nås, og når overløpsvinduet skifter), avvise `drain()` og komme ut av timerstien som et ubehandlet unntak
 *     (feillogglinjen: en ubehandlet avvisning). Fiksen (try/catch rundt de to overløpskallene, helst som én felles `logLine()` også for feillogglinjen) er ikke gjort: en endring i produksjonskode krever ny uavhengig review.
 * `drain()` sender alt som holdes tilbake og venter på alle utestående rapporter (tester og nedstenging). Feiler sinken, logges kun en kode, og de fjernede radene er uansett borte.
 */
export class RetrievalGuard {
  private readonly sink: RetrievalViolationSink;
  private readonly pending = new Set<Promise<void>>();
  private readonly buckets = new Map<string, CallBucket>();
  private readonly windows = new Map<string, ReportWindow>();
  private readonly coalesceMs: number;
  private readonly maxCoalesceMs: number;
  private readonly maxFull: number;
  private readonly windowMs: number;
  private readonly maxPending: number;
  private readonly maxBuckets: number;
  private readonly maxWindows: number;
  private readonly now: () => number;
  private readonly firstLine: boolean;
  private readonly shutdownProc: SignalDrainProc | undefined;
  private violationTotal = 0;
  private overflowTotal = 0;
  private overflowWindow: OverflowWindow | undefined;
  private lastEvictAt = Number.NEGATIVE_INFINITY;
  private shutdownTried = false;
  private leaveShutdown: (() => void) | undefined;

  constructor(options: RetrievalGuardOptions = {}) {
    this.sink = options.sink ?? consoleViolationSink;
    this.coalesceMs = options.coalesceMs ?? RETRIEVAL_REPORT_DEFAULTS.coalesceMs;
    this.maxCoalesceMs = options.maxCoalesceMs ?? RETRIEVAL_REPORT_DEFAULTS.maxCoalesceMs;
    this.maxFull = options.maxFullReportsPerWindow ?? RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow;
    this.windowMs = options.windowMs ?? RETRIEVAL_REPORT_DEFAULTS.windowMs;
    this.maxPending = options.maxPending ?? RETRIEVAL_REPORT_DEFAULTS.maxPending;
    this.maxBuckets = options.maxBuckets ?? RETRIEVAL_REPORT_DEFAULTS.maxBuckets;
    this.maxWindows = options.maxWindows ?? RETRIEVAL_REPORT_DEFAULTS.maxWindows;
    this.now = options.now ?? Date.now;
    this.firstLine = options.syncConsoleLine ?? options.sink === undefined;
    this.shutdownProc = options.shutdownProc;
  }

  /**
   * Standardvakten for en tjeneste med en Pool: konsoll + revisjonsrad. Den første konsolllinjen skrives synkront, og vakten melder seg lazy (ved det første bruddet) på nedstengingsdrainen for `process`
   * (`options.shutdownProc` overstyrer, for tester). Kallformen `RetrievalGuard.forPool(pool)` er uendret.
   */
  static forPool(pool: pg.Pool, options: Omit<RetrievalGuardOptions, "sink" | "syncConsoleLine"> = {}): RetrievalGuard {
    const audit = createAuditViolationSink(pool);
    return new RetrievalGuard({
      ...options,
      shutdownProc: options.shutdownProc ?? process,
      syncConsoleLine: true,
      sink: { report: async (scope, violations, meta) => { consoleViolationSink.report(scope, violations, meta); await audit.report(scope, violations, meta); } }
    });
  }

  /**
   * Melder vakten av nedstengingsdrainen (tester og opprydding). Idempotent og endelig: en løsnet vakt melder seg ikke på igjen. Lytterne på prosessen fjernes når den SISTE vakten er løsnet.
   */
  detachFromShutdown(): void {
    this.shutdownTried = true;
    const leave = this.leaveShutdown;
    this.leaveShutdown = undefined;
    leave?.();
  }

  /** Antall rader som til nå er fjernet av denne vakten (tester/diagnostikk). Teller ALT, også det rate-grensen og taket holder tilbake fra rapportene. */
  get violations(): number {
    return this.violationTotal;
  }

  /** Antall rapporter/kall som ikke ble startet fordi et tak var nådd (utestående rapporter, samlinger eller rate-vinduer). Radene er fjernet uansett; kun rapporteringen er hoppet over. */
  get overflowed(): number {
    return this.overflowTotal;
  }

  admit<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): T[] {
    const checked = validateRetrievedRows(rows, scope, accessors);
    if (checked.violations.length > 0) {
      this.violationTotal += checked.violations.length;
      this.joinShutdown();
      this.collect(scope, checked.violations);
    }
    return checked.admitted;
  }

  /** F3 (b): første brudd melder vakten på nedstengingsdrainen (én gang, aldri kast inn i et legitimt kall). Vakter uten `shutdownProc` (standardvakt, egen sink) melder seg aldri på. */
  private joinShutdown(): void {
    if (this.shutdownTried || this.shutdownProc === undefined) return;
    this.shutdownTried = true;
    try {
      this.leaveShutdown = registerRetrievalGuardForShutdown(this, this.shutdownProc);
    } catch {
      /* uten nedstengingsdrain er vakten som før: den synkrone linjen er fortsatt sporet */
    }
  }

  /** Avslutter kallene som er samlet nå: sender hver samlet rapport med en gang (uten å vente på sinken). Tester og tjenester som vet at et kall er ferdig bruker den. */
  flushCalls(): void {
    for (const key of [...this.buckets.keys()]) this.releaseBucket(key);
  }

  /** Sender alt som holdes tilbake (samlede kall og oppsummeringer) og venter på alle utestående rapporter (avviser ikke selv; forbehold: et `console.error` som selv kaster, se punkt 5 i docstringen til `RetrievalGuard`). */
  async drain(): Promise<void> {
    this.flushCalls();
    for (const [key, w] of [...this.windows]) {
      this.emitSummary(w);
      if (w.timer !== undefined) clearTimeout(w.timer);
      this.windows.delete(key);
    }
    // Overløpsvinduet avsluttes (og oppsummeres) synkront, FØR det ventes på sinken: en hengende sink skal ikke kunne holde oppsummeringen tilbake.
    if (this.overflowWindow !== undefined) this.endOverflowWindow(this.overflowWindow);
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private collect(scope: RetrievalScope, violations: readonly RetrievalViolation[]): void {
    let tenantKey = [scope.tenantId, baseEntry(scope.entry), scope.sessionId ?? "", scope.taskId ?? ""].join(NUL);
    const at = this.now();
    let bucket = this.buckets.get(tenantKey);
    let opened: ReportWindow | undefined;
    if (bucket === undefined) {
      let held = scope;
      if (this.buckets.size >= this.maxBuckets) {
        // F4: taket på samtidige samlinger er nådd. En ny (sesjon, oppgave)-nøkkel samles i ÉN delt overløpsbøtte per (organisasjon, inngang) uten sesjon, oppgave og aktør (ingen feil sesjon påføres, ingen brudd tapes).
        // Er også overløpsbøttene fylt (2 x taket), droppes bruddet: det telles som overløp, og lesingen er uendret.
        tenantKey = [scope.tenantId, baseEntry(scope.entry), "", ""].join(NUL);
        held = { entry: scope.entry, tenantId: scope.tenantId };
        bucket = this.buckets.get(tenantKey);
        if (bucket === undefined && this.buckets.size >= 2 * this.maxBuckets) {
          this.noteOverflow("bucket_cap_reached");
          return;
        }
      }
      if (bucket === undefined) {
        // Kallet hører til vinduet det startet i (rate-grensen og den første linjen telles der). Er taket på vinduer nådd og ingen er utløpt, hoppes rapporteringen over.
        opened = this.windowFor(held, at);
        if (opened === undefined) {
          this.noteOverflow("window_cap_reached");
          return;
        }
        bucket = { scope: held, violations: [], firstAt: at, timer: undefined, reserved: false, syncCount: 0 };
        this.buckets.set(tenantKey, bucket);
      }
    }
    for (const v of violations) if (bucket.violations.length < RETRIEVAL_REPORT_DEFAULTS.maxViolationsPerCall) bucket.violations.push(v);
    if (opened !== undefined) this.writeFirstLine(bucket, opened);
    if (bucket.timer !== undefined) clearTimeout(bucket.timer);
    // coalesceMs <= 0: ingen samling (hvert kall rapporteres med en gang); brukes av tester som vil se hvert ledd for seg.
    if (this.coalesceMs <= 0) {
      this.releaseBucket(tenantKey);
      return;
    }
    const wait = Math.max(0, Math.min(this.coalesceMs, this.maxCoalesceMs - (at - bucket.firstAt)));
    bucket.timer = setTimeout(() => this.releaseBucket(tenantKey), wait);
    bucket.timer.unref?.();
  }

  /**
   * F3 (a): den FØRSTE konsolllinjen per (organisasjon, inngang) og vindu, skrevet synkront når et kall starter (kun id-er og koder, aldri radinnhold). Bruker én av budsjettplassene i vinduet
   * (rapporten som senere sendes tar ikke en til) og endrer aldri svaret: en feil i utskriften svelges, og rapporten sendes som før (da med sin egen linje).
   */
  private writeFirstLine(bucket: CallBucket, w: ReportWindow): void {
    if (!this.firstLine) return;
    if (w.lineWritten || w.full >= this.maxFull) return;
    try {
      consoleViolationSink.report(bucket.scope, bucket.violations, { kind: "full" });
    } catch {
      return;
    }
    w.lineWritten = true;
    w.full += 1;
    bucket.reserved = true;
    bucket.syncCount = bucket.violations.length;
  }

  /**
   * Vinduet for (organisasjon, inngang) i `at`: det som løper, eller et nytt (et utløpt vindu avsluttes først og får sin oppsummering). HARDT tak (F4): er `maxWindows` nådd, ryddes utløpte vinduer (høyst én gang per
   * `evictIntervalMs`, aldri ellers i den varme banen), og finnes det fortsatt ingen plass, returneres `undefined` (kallet telles som overløp og hoppes over, lesingen er uendret).
   */
  private windowFor(scope: RetrievalScope, at: number): ReportWindow | undefined {
    const tenantWindowKey = [scope.tenantId, baseEntry(scope.entry)].join(NUL);
    let w = this.windows.get(tenantWindowKey);
    if (w !== undefined && at - w.start >= this.windowMs) {
      this.endWindow(tenantWindowKey, w);
      w = undefined;
    }
    if (w === undefined) {
      if (this.windows.size >= this.maxWindows) {
        if (at - this.lastEvictAt >= RETRIEVAL_REPORT_DEFAULTS.evictIntervalMs) {
          this.lastEvictAt = at;
          this.evictExpiredWindows(at);
        }
        if (this.windows.size >= this.maxWindows) return undefined;
      }
      const created: ReportWindow = { start: at, full: 0, suppressedReports: 0, suppressedViolations: 0, reasons: {}, scope, timer: undefined, lineWritten: false };
      created.timer = setTimeout(() => {
        if (this.windows.get(tenantWindowKey) === created) this.endWindow(tenantWindowKey, created);
      }, this.windowMs);
      created.timer.unref?.();
      this.windows.set(tenantWindowKey, created);
      w = created;
    }
    return w;
  }

  private releaseBucket(tenantKey: string): void {
    const bucket = this.buckets.get(tenantKey);
    if (bucket === undefined) return;
    this.buckets.delete(tenantKey);
    if (bucket.timer !== undefined) clearTimeout(bucket.timer);
    if (bucket.reserved) {
      // Plassen i vinduet og den første konsolllinjen er tatt allerede (F3 a). Kom det flere ledd ETTER linjen, skrives den samlede linjen også: konsollen mister aldri et ledd.
      this.dispatch(bucket.scope, bucket.violations, bucket.violations.length === bucket.syncCount ? { kind: "full", console_written: true } : { kind: "full" });
      return;
    }
    const w = this.windowFor(bucket.scope, this.now());
    if (w === undefined) {
      this.noteOverflow("window_cap_reached"); // vinduet gikk ut mens kallet ble samlet og taket er fullt: rapporten hoppes over (bruddet er telt, raden er fjernet)
      return;
    }
    if (w.full < this.maxFull) {
      w.full += 1;
      this.dispatch(bucket.scope, bucket.violations, { kind: "full" });
    } else {
      w.suppressedReports += 1;
      w.suppressedViolations += bucket.violations.length;
      w.scope = bucket.scope;
      for (const v of bucket.violations) w.reasons[v.reason] = (w.reasons[v.reason] ?? 0) + 1;
    }
  }

  private endWindow(wkey: string, w: ReportWindow): void {
    if (w.timer !== undefined) clearTimeout(w.timer);
    this.windows.delete(wkey);
    this.emitSummary(w);
  }

  private evictExpiredWindows(at: number): void {
    for (const [key, w] of [...this.windows]) if (at - w.start >= this.windowMs) this.endWindow(key, w);
  }

  /** Sender ÉN oppsummering for det som ble holdt tilbake i vinduet (og nullstiller tellerne). Ingenting å sende = ingenting sendt. */
  private emitSummary(w: ReportWindow): void {
    if (w.suppressedReports === 0) return;
    const meta: RetrievalReportMeta = {
      kind: "summary", suppressed_reports: w.suppressedReports, suppressed_violations: w.suppressedViolations, suppressed_reasons: { ...w.reasons }, window_ms: this.windowMs
    };
    w.suppressedReports = 0;
    w.suppressedViolations = 0;
    w.reasons = {};
    this.dispatch(w.scope, [], meta);
  }

  /**
   * Teller en rapport som ikke ble startet (aldri et innhold). Overløpet logges ÉN gang per (vindu, kode) med en gang (første linje), og når vinduet utløper (timer, neste overløp i et nytt vindu eller `drain()`)
   * skrives ÉN oppsummering med antallet (`overflowed_reports`, `by_code`): et pågående overløp er synlig uten at hvert overløpt kall skriver en linje (som selv ville vært en flom). Vinduet er vaktens (`windowMs`).
   */
  private noteOverflow(code: OverflowCode): void {
    this.overflowTotal += 1;
    const at = this.now();
    let w = this.overflowWindow;
    if (w !== undefined && at - w.start >= this.windowMs) {
      this.endOverflowWindow(w);
      w = undefined;
    }
    if (w === undefined) {
      const opened: OverflowWindow = { start: at, total: 0, byCode: {}, timer: undefined };
      opened.timer = setTimeout(() => {
        if (this.overflowWindow === opened) this.endOverflowWindow(opened);
      }, this.windowMs);
      opened.timer.unref?.();
      this.overflowWindow = opened;
      w = opened;
    }
    w.total += 1;
    const before = w.byCode[code] ?? 0;
    w.byCode[code] = before + 1;
    if (before === 0) {
      const cap = code === "pending_cap_reached" ? { max_pending: this.maxPending } : code === "bucket_cap_reached" ? { max_buckets: this.maxBuckets } : { max_windows: this.maxWindows };
      console.error(JSON.stringify({ msg: "retrieval_violation_report_overflow", code, ...cap }));
    }
  }

  private endOverflowWindow(w: OverflowWindow): void {
    if (w.timer !== undefined) clearTimeout(w.timer);
    if (this.overflowWindow === w) this.overflowWindow = undefined;
    console.error(JSON.stringify({ msg: "retrieval_violation_report_overflow_summary", overflowed_reports: w.total, by_code: { ...w.byCode }, window_ms: this.windowMs }));
  }

  private dispatch(scope: RetrievalScope, violations: readonly RetrievalViolation[], meta: RetrievalReportMeta): void {
    if (this.pending.size >= this.maxPending) {
      this.noteOverflow("pending_cap_reached");
      return;
    }
    let run: Promise<void>;
    try {
      run = Promise.resolve(this.sink.report(scope, violations, meta));
    } catch {
      run = Promise.reject(new Error("sink_threw"));
    }
    const guarded = run.catch(() => {
      console.error(JSON.stringify({ msg: "retrieval_violation_report_failed", entry: scope.entry, code: "sink_failed" }));
    });
    this.pending.add(guarded);
    void guarded.finally(() => this.pending.delete(guarded));
  }
}

/**
 * Vaktene som drenes av nedstengingen for én prosess (F3 b). Oppføringene er `WeakRef`, men en vakt uten bruk kan IKKE alltid samles opp av søppeltømmeren: den FØRSTE vakten som melder seg holdes i live så lenge deltakeren er registrert
 * (i praksis så lenge prosessen lever), fordi lukningen til `drain` deler V8-kontekst med oppslagspilen i `registerRetrievalGuardForShutdown`, og den pilen fanger vakten. Senere vakter uten bruk kan samles (målt med en `--expose-gc`-probe, ikke pinnet av noen test).
 * Opprydningsløkken (`SHUTDOWN_SWEEP`) er derfor delvis uten virkning (oppføringen og lytterne kan ikke fjernes så lenge den første vakten lever) og IKKE testet (GC-avhengig). Praktisk virkning er ingen i dag: vaktene lever prosessen ut.
 * DEFERRED til hygienepakken (en endring i produksjonskode krever ny uavhengig review): opprett nedstengingsoppføringen på modulnivå og bruk en vanlig løkke i stedet for oppslagspilen.
 */
interface ShutdownEntry {
  guards: Set<WeakRef<RetrievalGuard>>;
  unregister: () => void;
}

const SHUTDOWN_ENTRIES = new WeakMap<object, ShutdownEntry>();

function retireShutdownEntry(proc: object, entry: ShutdownEntry): void {
  if (SHUTDOWN_ENTRIES.get(proc) === entry) SHUTDOWN_ENTRIES.delete(proc);
  entry.unregister();
}

/** Rydder en vakt som er samlet opp av søppeltømmeren: referansen fjernes, og lytterne forsvinner når den siste er borte. Delvis uten virkning og IKKE testet (GC-avhengig): se `ShutdownEntry`. */
const SHUTDOWN_SWEEP = new FinalizationRegistry<{ proc: object; entry: ShutdownEntry; ref: WeakRef<RetrievalGuard> }>(({ proc, entry, ref }) => {
  entry.guards.delete(ref);
  if (entry.guards.size === 0) retireShutdownEntry(proc, entry);
});

/**
 * F3 (b): melder en vakt på den felles nedstengingsdrainen (`registerSignalDrain`). ÉN deltaker per prosess uansett hvor mange vakter det er (derfor ÉN lytter per signal): ved SIGTERM/SIGINT drenes ALLE registrerte vakter
 * samtidig, innen `RETRIEVAL_REPORT_DEFAULTS.shutdownDeadlineMs`, før signalet sendes på nytt. Idempotent per (prosess, vakt). Returnerer en funksjon som melder vakten av igjen (idempotent); lytterne fjernes når den siste er av.
 * `RetrievalGuard.forPool` bruker denne lazy ved det første bruddet; tester gir en falsk prosess.
 */
export function registerRetrievalGuardForShutdown(guard: RetrievalGuard, proc: SignalDrainProc = process): () => void {
  let entry = SHUTDOWN_ENTRIES.get(proc);
  if (entry === undefined) {
    const guards = new Set<WeakRef<RetrievalGuard>>();
    const created: ShutdownEntry = { guards, unregister: () => undefined };
    created.unregister = registerSignalDrain(
      {
        name: "retrieval_guard",
        deadlineMs: RETRIEVAL_REPORT_DEFAULTS.shutdownDeadlineMs,
        drain: async () => {
          await Promise.allSettled([...guards].map((ref) => ref.deref()?.drain()));
        }
      },
      { proc }
    );
    SHUTDOWN_ENTRIES.set(proc, created);
    entry = created;
  }
  const joined = entry;
  let ref = [...joined.guards].find((existing) => existing.deref() === guard);
  if (ref === undefined) {
    ref = new WeakRef(guard);
    joined.guards.add(ref);
    SHUTDOWN_SWEEP.register(guard, { proc, entry: joined, ref }, ref);
  }
  const mine = ref;
  // Idempotent uten eget flagg: `delete` er det, og `retireShutdownEntry` rører aldri en nyere registrering for samme prosess.
  return () => {
    SHUTDOWN_SWEEP.unregister(mine);
    joined.guards.delete(mine);
    if (joined.guards.size === 0) retireShutdownEntry(proc, joined);
  };
}
