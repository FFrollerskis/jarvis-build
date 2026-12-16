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
  report(scope: RetrievalScope, violations: readonly RetrievalViolation[]): void | Promise<void>;
}

function summarize(violations: readonly RetrievalViolation[]): { count: number; reasons: Record<string, number>; foreign_tenant_fingerprints: string[] } {
  const reasons: Record<string, number> = {};
  const foreign = new Set<string>();
  for (const v of violations) {
    reasons[v.reason] = (reasons[v.reason] ?? 0) + 1;
    if (v.foreign_tenant_fingerprint !== undefined) foreign.add(v.foreign_tenant_fingerprint);
  }
  return { count: violations.length, reasons, foreign_tenant_fingerprints: [...foreign].sort().slice(0, 10) };
}

/** Strukturert feillogg (kun koder, tellere og fingeravtrykk - aldri innhold). */
export const consoleViolationSink: RetrievalViolationSink = {
  report(scope, violations) {
    console.error(
      JSON.stringify({
        msg: "retrieval_isolation_violation",
        entry: scope.entry,
        tenant_id: scope.tenantId,
        ...(scope.sessionId !== undefined ? { session_id: scope.sessionId } : {}),
        ...(scope.taskId !== undefined ? { task_id: scope.taskId } : {}),
        ...summarize(violations)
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
    async report(scope, violations) {
      if (typeof scope.tenantId !== "string" || scope.tenantId.length === 0) return; // ingen tenant å skrive revisjon for: konsollsinken har allerede varslet
      await withTenantTransaction(pool, scope.tenantId, async (client) => {
        await writeAudit(
          client,
          { tenant_id: scope.tenantId, person_id: scope.actorPersonId ?? "system", ...(scope.sessionId !== undefined ? { session_id: scope.sessionId } : {}) },
          {
            type: "retrieval_isolation_violation",
            decision: "DENY",
            reason: "rows_dropped_before_return",
            ...(scope.taskId !== undefined ? { task_id: scope.taskId } : {}),
            payload: { entry: scope.entry, ...summarize(violations) }
          }
        );
      });
    }
  };
}

export interface RetrievalGuardOptions {
  sink?: RetrievalViolationSink;
}

/**
 * Tjenestenes inngang: `admit(rows, scope)` returnerer KUN de beviselig tilhørende radene og rapporterer resten (sinken kalles uten å vente; `drain()` venter på alle
 * utestående rapporter og brukes av tester og ved nedstenging). Rapporteringen er best-effort: feiler sinken, logges kun en kode, og de fjernede radene er uansett borte.
 */
export class RetrievalGuard {
  private readonly sink: RetrievalViolationSink;
  private readonly pending = new Set<Promise<void>>();
  private violationTotal = 0;

  constructor(options: RetrievalGuardOptions = {}) {
    this.sink = options.sink ?? consoleViolationSink;
  }

  /** Standardvakten for en tjeneste med en Pool: konsoll + revisjonsrad. */
  static forPool(pool: pg.Pool): RetrievalGuard {
    const audit = createAuditViolationSink(pool);
    return new RetrievalGuard({ sink: { report: async (scope, violations) => { consoleViolationSink.report(scope, violations); await audit.report(scope, violations); } } });
  }

  /** Antall rader som til nå er fjernet av denne vakten (tester/diagnostikk). */
  get violations(): number {
    return this.violationTotal;
  }

  admit<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): T[] {
    const checked = validateRetrievedRows(rows, scope, accessors);
    if (checked.violations.length > 0) {
      this.violationTotal += checked.violations.length;
      this.track(scope, checked.violations);
    }
    return checked.admitted;
  }

  /** Venter på alle utestående rapporter (kaster aldri). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private track(scope: RetrievalScope, violations: readonly RetrievalViolation[]): void {
    let run: Promise<void>;
    try {
      run = Promise.resolve(this.sink.report(scope, violations));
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
