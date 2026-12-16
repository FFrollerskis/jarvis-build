import { createHash } from "node:crypto";
import type pg from "pg";
import { writeAudit } from "../services/audit-writer.ts";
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
 *  - ren og synkron: ingen I/O i valideringen; rapporteringen er separat og best-effort (en feilende sink gir aldri en lekkasje, og kaster aldri inn i et legitimt kall);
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
  /** Tak på utestående rapporter (ikke ferdige). Overløp telles og blokkerer aldri en lesing. */
  maxPending: 64,
  /** Tak på antall enkeltovertredelser som holdes for ett kall (resten er telt i `violations`-telleren, ikke i rapporten). */
  maxViolationsPerCall: 1_000,
  /** Tak på samtidige rate-vinduer (organisasjon x inngang); utløpte vinduer ryddes først. */
  maxWindows: 1_024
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
  /** Tak på utestående rapporter; overløp telles (`overflowed`) og blokkerer aldri en lesing. */
  maxPending?: number;
  /** Klokke (ms) for vinduene; tester setter den. Standard `Date.now`. */
  now?: () => number;
}

/** Brudd samlet for ÉTT kall (alle ledd) til rapporten sendes. */
interface CallBucket {
  scope: RetrievalScope;
  violations: RetrievalViolation[];
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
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
}

const NUL = String.fromCharCode(0);

/**
 * Tjenestenes inngang: `admit(rows, scope)` returnerer KUN de beviselig tilhørende radene og rapporterer resten. Rapporteringen er best-effort og strupet (F2):
 *  1. SAMLING PER KALL: brudd fra leddene i ett kall (samme organisasjon, inngang uten `#ledd`, sesjon og oppgave) holdes til kallet er stille (`coalesceMs`) eller `flushCalls()`/`drain()`, og sendes som ÉN rapport.
 *  2. RATE-GRENSE: per (organisasjon, inngang) per vindu føres de første `maxFullReportsPerWindow` rapportene fullt ut (det FØRSTE bruddet i et vindu alltid); resten telles og føres som ÉN oppsummering
 *     når vinduet utløper (eller ved `drain()`), uten enkeltrader.
 *  3. TAK: høyst `maxPending` utestående rapporter; overløp telles (`overflowed`) og logges som en kode. Ingenting av dette endrer svaret eller blokkerer en lesing.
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
  private readonly now: () => number;
  private violationTotal = 0;
  private overflowTotal = 0;
  private overflowLogged = false;

  constructor(options: RetrievalGuardOptions = {}) {
    this.sink = options.sink ?? consoleViolationSink;
    this.coalesceMs = options.coalesceMs ?? RETRIEVAL_REPORT_DEFAULTS.coalesceMs;
    this.maxCoalesceMs = options.maxCoalesceMs ?? RETRIEVAL_REPORT_DEFAULTS.maxCoalesceMs;
    this.maxFull = options.maxFullReportsPerWindow ?? RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow;
    this.windowMs = options.windowMs ?? RETRIEVAL_REPORT_DEFAULTS.windowMs;
    this.maxPending = options.maxPending ?? RETRIEVAL_REPORT_DEFAULTS.maxPending;
    this.now = options.now ?? Date.now;
  }

  /** Standardvakten for en tjeneste med en Pool: konsoll + revisjonsrad. */
  static forPool(pool: pg.Pool): RetrievalGuard {
    const audit = createAuditViolationSink(pool);
    return new RetrievalGuard({ sink: { report: async (scope, violations, meta) => { consoleViolationSink.report(scope, violations, meta); await audit.report(scope, violations, meta); } } });
  }

  /** Antall rader som til nå er fjernet av denne vakten (tester/diagnostikk). Teller ALT, også det rate-grensen og taket holder tilbake fra rapportene. */
  get violations(): number {
    return this.violationTotal;
  }

  /** Antall rapporter som ikke ble startet fordi taket på utestående rapporter var nådd. */
  get overflowed(): number {
    return this.overflowTotal;
  }

  admit<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): T[] {
    const checked = validateRetrievedRows(rows, scope, accessors);
    if (checked.violations.length > 0) {
      this.violationTotal += checked.violations.length;
      this.collect(scope, checked.violations);
    }
    return checked.admitted;
  }

  /** Avslutter kallene som er samlet nå: sender hver samlet rapport med en gang (uten å vente på sinken). Tester og tjenester som vet at et kall er ferdig bruker den. */
  flushCalls(): void {
    for (const key of [...this.buckets.keys()]) this.releaseBucket(key);
  }

  /** Sender alt som holdes tilbake (samlede kall og oppsummeringer) og venter på alle utestående rapporter (kaster aldri). */
  async drain(): Promise<void> {
    this.flushCalls();
    for (const [key, w] of [...this.windows]) {
      this.emitSummary(w);
      if (w.timer !== undefined) clearTimeout(w.timer);
      this.windows.delete(key);
    }
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
    this.overflowLogged = false;
  }

  private collect(scope: RetrievalScope, violations: readonly RetrievalViolation[]): void {
    const tenantKey = [scope.tenantId, baseEntry(scope.entry), scope.sessionId ?? "", scope.taskId ?? ""].join(NUL);
    const at = this.now();
    let bucket = this.buckets.get(tenantKey);
    if (bucket === undefined) {
      bucket = { scope, violations: [], firstAt: at, timer: undefined };
      this.buckets.set(tenantKey, bucket);
    }
    for (const v of violations) if (bucket.violations.length < RETRIEVAL_REPORT_DEFAULTS.maxViolationsPerCall) bucket.violations.push(v);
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

  private releaseBucket(tenantKey: string): void {
    const bucket = this.buckets.get(tenantKey);
    if (bucket === undefined) return;
    this.buckets.delete(tenantKey);
    if (bucket.timer !== undefined) clearTimeout(bucket.timer);
    const tenantWindowKey = [bucket.scope.tenantId, baseEntry(bucket.scope.entry)].join(NUL);
    const at = this.now();
    let w = this.windows.get(tenantWindowKey);
    if (w !== undefined && at - w.start >= this.windowMs) {
      this.endWindow(tenantWindowKey, w);
      w = undefined;
    }
    if (w === undefined) {
      if (this.windows.size >= RETRIEVAL_REPORT_DEFAULTS.maxWindows) this.evictExpiredWindows(at);
      w = { start: at, full: 0, suppressedReports: 0, suppressedViolations: 0, reasons: {}, scope: bucket.scope, timer: undefined };
      const created = w;
      created.timer = setTimeout(() => {
        if (this.windows.get(tenantWindowKey) === created) this.endWindow(tenantWindowKey, created);
      }, this.windowMs);
      created.timer.unref?.();
      this.windows.set(tenantWindowKey, created);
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

  private dispatch(scope: RetrievalScope, violations: readonly RetrievalViolation[], meta: RetrievalReportMeta): void {
    if (this.pending.size >= this.maxPending) {
      this.overflowTotal += 1;
      if (!this.overflowLogged) {
        this.overflowLogged = true;
        console.error(JSON.stringify({ msg: "retrieval_violation_report_overflow", code: "pending_cap_reached", max_pending: this.maxPending }));
      }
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
