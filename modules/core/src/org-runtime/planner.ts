import type pg from "pg";
import {
  ORG_RUNTIME_AUDIT_TYPES, connectionsMode, isValidTenantIdInput, isVaultEnvironment,
  type ConnectionsMode, type OrgRuntimeAuditType, type OrgRuntimeContext, type OrgRuntimeSignalKind, type SweepExclusionCode, type SweepFanoutSpec, type VaultEnvironment
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import type { ConnectionReader } from "../connections/types.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { CONNECTION_FACTS_NOT_READ, connectionFactsNeeded, decideSweepTarget, type OrgFacts, type SweepConnectionFacts, type SweepDecision } from "./decision.ts";
import { PgOrgFactsReader, TtlCache, type OrgBaseFacts, type OrgFactsReader } from "./facts.ts";
import { OrgRuntimeError } from "./scope.ts";
import { SWEEP_REGISTRY } from "./sweep-registry.ts";

/**
 * WP-MC9 del a (A2, A6): PLANLEGGEREN. Gjør den rene avgjørelsen (`decision.ts`) om til noe et sveip kan bruke: `plan(navn, gammelListe)` gir målene (alltid en DELMENGDE av den gamle katalogen, samme rekkefølge, aldri utvidet) og de ekskluderte med kode, og `admit(navn, tenant)`
 * gjør SAMME avgjørelse én gang til per iterasjon (to uavhengige håndhevingspunkter, én avgjørelsesfunksjon og én delt cache). Alt skjer i ORGENS egen kontekst: faktaene leses per tenant under RLS, og revisjonsraden skrives i orgens EGEN tenant.
 *
 * Modus: `enforce` fjerner ekskluderte fra listen og lar `inOrgRuntime` stoppe kroppen; `observe` endrer ALDRI utfallet (hele den gamle listen, kroppen kjører) men reviderer `org_runtime.would_exclude`. Lesefeil = `unavailable` (fail closed): tenanten BLIR I LISTEN, og
 * `inOrgRuntime` kaster en typet feil i `enforce` slik at sveipets eksisterende `catch` bokfører den (D-442).
 *
 * Revisjon (best effort, aldri en endring av avgjørelsen): `org_runtime.fanout_excluded` (enforce, `DENY`) eller `org_runtime.would_exclude` (observe, `ALLOW`) i orgens tenant, kun sveipnavn, kode, modus, miljø og (for retensjonssveip) en fast setning om at oppbevaringen ikke kjørte. Dedupe i minnet per
 * prosess + dag + type + sveip + tenant + kode (FIFO-tak); en nøkkel merkes kun etter en VELLYKKET skriving. Prosessloggen bærer kun antall.
 *
 * A6: `findExternalOwnerTenants` over prosessens owner_tenants (cache <= 60 s). Et funn gir signalet `external_tenant_in_owner_tenants` og ekskluderer tenanten fra ALLE sveip. Prosessen stoppes IKKE her (oppstartsvaktene i MC2/MC7 står urørt; om et kjøretidsfunn skal stoppe prosessen er et åpent valg).
 */
export interface SweepPlan {
  readonly sweep: string;
  readonly mode: "observe" | "enforce";
  /** Tenantene sveipet skal gå over. `enforce`: uten de ekskluderte. `observe`: hele den gamle listen. Aldri flere enn den gamle listen. */
  readonly targets: string[];
  /** Policy-ekskluderte (i `observe`: de som ville blitt det). */
  readonly excluded: ReadonlyArray<{ readonly tenant_id: string; readonly code: SweepExclusionCode }>;
  /** Tenanter der faktaene ikke lot seg lese; de ligger fortsatt i `targets`. */
  readonly unavailable: readonly string[];
}

/** Det `install.ts` trenger av en runtime. `sweep` er en vilkårlig streng her (en ukjent kaster `org_runtime_unknown_sweep`); kallestedene er typet med `SweepName`. */
export interface OrgRuntime {
  readonly mode: "observe" | "enforce";
  readonly environment: VaultEnvironment;
  plan(sweep: string, legacyTenantIds: readonly string[]): Promise<SweepPlan>;
  admit(sweep: string, tenantId: string): Promise<SweepDecision>;
  contextFor(sweep: string, tenantId: string): OrgRuntimeContext;
}

/**
 * Egress-predikatet porten i `ToolGateway` bruker (del b): SAMME bufrede A6-lesing som planleggeren (TTL høyst 60 s), så porten og sveipene aldri kan være uenige om hvem som er ekstern. `false` uten noen lesing for en tenant som ikke står i
 * owner_tenants; `null` = eierskapet lot seg ikke lese (porten feiler lukket i `enforce`).
 */
export interface OrgRuntimeEgress {
  externalOwnerTenant(tenantId: string): Promise<boolean | null>;
}

export interface OrgRuntimeSignal {
  readonly kind: OrgRuntimeSignalKind;
  readonly count: number;
}

/** Senere sikkerhetshendelses-kanal (MC13a). `emit` må ikke kaste; en feil her svelges av planleggeren. Standard: én logglinje med kun koden og antallet. */
export interface OrgRuntimeSignalSink {
  emit(signal: OrgRuntimeSignal): void;
}

export interface OrgRuntimeAuditEntry {
  readonly tenant_id: string;
  readonly type: OrgRuntimeAuditType;
  readonly sweep: string;
  readonly code: SweepExclusionCode;
  readonly mode: "observe" | "enforce";
  readonly environment: VaultEnvironment;
  readonly retention: boolean;
}

export interface OrgRuntimeAuditSink {
  record(entry: OrgRuntimeAuditEntry): Promise<void>;
}

const RETENTION_NOTE_ENFORCE = "Oppbevaringssveipet kjørte ikke for denne organisasjonen: dataene konsolideres eller slettes ikke etter policy i dette sveipet.";
const RETENTION_NOTE_OBSERVE = "Oppbevaringssveipet ville ikke ha kjørt for denne organisasjonen: dataene ville ikke blitt konsolidert eller slettet etter policy i dette sveipet.";

/** Revisjon via den ENE skriveren (`writeAudit`: skanner nyttelasten og reason sentralt), i orgens EGEN tenant, med `person_id: "system"`. Hver rad skrives i en egen kort tenant-transaksjon. */
export class PgOrgRuntimeAuditSink implements OrgRuntimeAuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async record(entry: OrgRuntimeAuditEntry): Promise<void> {
    const enforce = entry.type === "org_runtime.fanout_excluded";
    await withTenantTransaction(this.pool, entry.tenant_id, (client) =>
      writeAudit(client, { tenant_id: entry.tenant_id, person_id: "system" }, {
        type: entry.type,
        decision: enforce ? "DENY" : "ALLOW",
        reason: entry.code,
        payload: {
          mode: entry.mode, sweep: entry.sweep, code: entry.code, environment: entry.environment, retention: entry.retention,
          ...(entry.retention ? { retention_effect: enforce ? "not_run" : "would_not_run", note: enforce ? RETENTION_NOTE_ENFORCE : RETENTION_NOTE_OBSERVE } : {})
        }
      })
    );
  }
}

export interface OrgRuntimeDeps {
  readonly pool: pg.Pool;
  readonly mode: "observe" | "enforce";
  /** Prosessens validerte miljø (`JARVIS_ENV`). */
  readonly environment: VaultEnvironment;
  /** Prosessens owner_tenants (A6). Tom liste = ingen kjøretidsrevalidering. */
  readonly ownerTenants: readonly string[];
  /** MC6a-modusen (`JARVIS_MC_CONNECTIONS`); standard leses fra prosessmiljøet. */
  readonly connectionsMode?: ConnectionsMode;
  /**
   * Leseren for V3/per_org; standard `PgConnectionReader(pool)`. Ignoreres når `facts` er satt. MERK: serversidegrensene (`lock_timeout`/`statement_timeout`) gjelder kun transaksjoner som åpnes via den innpakkede poolen (`timeboxedPool`); en leser med EGEN pool får kun den ytre grensen,
   * og en avbrutt lesing kan holde en forbindelse til låsen slippes. Wiring (del b) injiserer derfor aldri en leser eller faktaport med egen pool.
   */
  readonly connectionReader?: ConnectionReader;
  /** Registeret; standard `SWEEP_REGISTRY`. Testene gir syntetiske rader (f.eks. et `per_org`-sveip). */
  readonly registry?: ReadonlyMap<string, SweepFanoutSpec>;
  /** Faktaporten; standard `PgOrgFactsReader(pool, connectionReader)`. Samme forbehold som for `connectionReader`: en egen faktaport bruker sin egen pool og de grensene den selv setter. */
  readonly facts?: OrgFactsReader;
  readonly audit?: OrgRuntimeAuditSink;
  readonly signals?: OrgRuntimeSignalSink;
  readonly now?: () => Date;
  /** Cache-TTL i ms (standard 30 000, høyst 60 000, 0 = ingen cache). */
  readonly cacheTtlMs?: number;
  /** Tak for antall oppføringer per cache (standard 2048). */
  readonly cacheMaxEntries?: number;
  /** Prosessloggen (kun antall). Standard `console.log` av én JSON-linje. */
  readonly log?: (line: Record<string, unknown>) => void;
}

export const ORG_RUNTIME_DEFAULT_CACHE_TTL_MS = 30_000;
export const ORG_RUNTIME_MAX_CACHE_TTL_MS = 60_000;
export const ORG_RUNTIME_DEFAULT_CACHE_MAX_ENTRIES = 2_048;
const AUDIT_DEDUPE_MAX_KEYS = 4_096;

export class OrgRuntimeConfigError extends Error {
  constructor(readonly code: "mode_invalid" | "environment_invalid" | "owner_tenants_invalid" | "cache_invalid") {
    super(`org_runtime_config_invalid: ${code}`);
    this.name = "OrgRuntimeConfigError";
  }
}

const connectionKey = (tenantId: string, environment: string, connectorIds: readonly string[]): string => `${tenantId}|${environment}|${connectorIds.join(",")}`;

class OrgRuntimeImpl implements OrgRuntime, OrgRuntimeEgress {
  readonly mode: "observe" | "enforce";
  readonly environment: VaultEnvironment;
  readonly #ownerTenants: ReadonlySet<string>;
  readonly #ownerTenantList: readonly string[];
  readonly #connectionsMode: ConnectionsMode;
  readonly #registry: ReadonlyMap<string, SweepFanoutSpec>;
  readonly #facts: OrgFactsReader;
  readonly #audit: OrgRuntimeAuditSink;
  readonly #signals: OrgRuntimeSignalSink;
  readonly #now: () => Date;
  readonly #log: (line: Record<string, unknown>) => void;
  readonly #orgCache: TtlCache<OrgBaseFacts>;
  readonly #externalCache: TtlCache<ReadonlySet<string>>;
  readonly #connectionCache: TtlCache<SweepConnectionFacts>;
  /** Nøkler for revisjonsrader som er SKREVET (FIFO-tak). */
  readonly #audited = new Map<string, true>();

  constructor(deps: OrgRuntimeDeps) {
    if (deps.mode !== "observe" && deps.mode !== "enforce") throw new OrgRuntimeConfigError("mode_invalid");
    if (!isVaultEnvironment(deps.environment)) throw new OrgRuntimeConfigError("environment_invalid");
    if (!Array.isArray(deps.ownerTenants) || deps.ownerTenants.some((t) => !isValidTenantIdInput(t))) throw new OrgRuntimeConfigError("owner_tenants_invalid");
    const ttl = deps.cacheTtlMs ?? ORG_RUNTIME_DEFAULT_CACHE_TTL_MS;
    const maxEntries = deps.cacheMaxEntries ?? ORG_RUNTIME_DEFAULT_CACHE_MAX_ENTRIES;
    if (!Number.isSafeInteger(ttl) || ttl < 0 || ttl > ORG_RUNTIME_MAX_CACHE_TTL_MS || !Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new OrgRuntimeConfigError("cache_invalid");
    this.mode = deps.mode;
    this.environment = deps.environment;
    this.#ownerTenantList = Object.freeze([...new Set(deps.ownerTenants)]);
    this.#ownerTenants = new Set(this.#ownerTenantList);
    this.#connectionsMode = deps.connectionsMode ?? connectionsMode();
    this.#registry = deps.registry ?? SWEEP_REGISTRY;
    this.#facts = deps.facts ?? new PgOrgFactsReader(deps.pool, deps.connectionReader);
    this.#audit = deps.audit ?? new PgOrgRuntimeAuditSink(deps.pool);
    this.#signals = deps.signals ?? { emit: (signal) => console.log(JSON.stringify({ msg: "org_runtime_signal", kind: signal.kind, count: signal.count })) };
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
    const nowMs = (): number => this.#now().getTime();
    this.#orgCache = new TtlCache(ttl, maxEntries, nowMs);
    this.#externalCache = new TtlCache(ttl, 1, nowMs);
    this.#connectionCache = new TtlCache(ttl, maxEntries, nowMs);
  }

  /** ES-`#private`: planleggeren holder pool/lesere/cache; ingenting skal kunne leses ut via `util.inspect`/`JSON.stringify`. */
  toJSON(): { name: string; mode: "observe" | "enforce"; environment: VaultEnvironment } {
    return { name: "org-runtime", mode: this.mode, environment: this.environment };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `OrgRuntime<${this.mode}/${this.environment}>`;
  }

  #spec(sweep: string): Readonly<SweepFanoutSpec> {
    const spec = this.#registry.get(sweep);
    if (spec === undefined) throw new OrgRuntimeError("org_runtime_unknown_sweep");
    return spec;
  }

  contextFor(sweep: string, tenantId: string): OrgRuntimeContext {
    const spec = this.#spec(sweep);
    return { tenant_id: tenantId, environment: this.environment, job_class: "scheduled", job_id: sweep, capability: { sweep, connector_ids: [...spec.connector_ids] } };
  }

  async #externalOwnerTenants(): Promise<ReadonlySet<string> | null> {
    const cached = this.#externalCache.get("owner_tenants");
    if (cached !== undefined) return cached;
    try {
      const external = await this.#facts.readExternalOwnerTenants(this.#ownerTenantList);
      const set: ReadonlySet<string> = new Set(external);
      this.#externalCache.set("owner_tenants", set);
      if (set.size > 0) {
        try {
          this.#signals.emit({ kind: "external_tenant_in_owner_tenants", count: set.size });
        } catch {
          /* signalet er best effort og kan aldri endre en avgjørelse */
        }
      }
      return set;
    } catch {
      return null;
    }
  }

  async externalOwnerTenant(tenantId: string): Promise<boolean | null> {
    if (!this.#ownerTenants.has(tenantId)) return false;
    const external = await this.#externalOwnerTenants();
    return external === null ? null : external.has(tenantId);
  }

  async #orgFacts(tenantId: string): Promise<OrgBaseFacts | null> {
    const cached = this.#orgCache.get(tenantId);
    if (cached !== undefined) return cached;
    try {
      const facts = await this.#facts.readOrg(tenantId);
      this.#orgCache.set(tenantId, facts);
      return facts;
    } catch {
      return null;
    }
  }

  async #connectionFacts(tenantId: string, spec: Readonly<SweepFanoutSpec>): Promise<SweepConnectionFacts | null> {
    const key = connectionKey(tenantId, this.environment, spec.connector_ids);
    const cached = this.#connectionCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const facts = await this.#facts.readConnections({ tenant_id: tenantId, environment: this.environment, connector_ids: spec.connector_ids, now: this.#now() });
      this.#connectionCache.set(key, facts);
      return facts;
    } catch {
      return null;
    }
  }

  async #decide(spec: Readonly<SweepFanoutSpec>, tenantId: string): Promise<SweepDecision> {
    const env = { connections_mode: this.#connectionsMode };
    const base = await this.#orgFacts(tenantId);
    if (base === null) return decideSweepTarget(spec, null, CONNECTION_FACTS_NOT_READ, env);
    let externalInOwnerTenants = false;
    if (this.#ownerTenants.has(tenantId)) {
      const external = await this.#externalOwnerTenants();
      if (external === null) return decideSweepTarget(spec, null, CONNECTION_FACTS_NOT_READ, env);
      externalInOwnerTenants = external.has(tenantId);
    }
    const facts: OrgFacts = { tenant_kind: base.tenant_kind, profile: base.profile, external_in_owner_tenants: externalInOwnerTenants };
    let connections: SweepConnectionFacts = CONNECTION_FACTS_NOT_READ;
    if (connectionFactsNeeded(spec, facts, env)) {
      const read = await this.#connectionFacts(tenantId, spec);
      if (read === null) return decideSweepTarget(spec, null, CONNECTION_FACTS_NOT_READ, env);
      connections = read;
    }
    return decideSweepTarget(spec, facts, connections, env);
  }

  /** Reviderer en ekskludering i orgens tenant (best effort). `true` = skrevet (eller allerede skrevet i dag), `false` = feilet. */
  async #recordExclusion(sweep: string, spec: Readonly<SweepFanoutSpec>, tenantId: string, code: SweepExclusionCode): Promise<boolean> {
    const type: OrgRuntimeAuditType = this.mode === "enforce" ? ORG_RUNTIME_AUDIT_TYPES[0] : ORG_RUNTIME_AUDIT_TYPES[1];
    const key = `${this.#now().toISOString().slice(0, 10)}|${type}|${sweep}|${tenantId}|${code}`;
    if (this.#audited.has(key)) return true;
    try {
      await this.#audit.record({ tenant_id: tenantId, type, sweep, code, mode: this.mode, environment: this.environment, retention: spec.retention });
    } catch {
      return false;
    }
    this.#audited.set(key, true);
    while (this.#audited.size > AUDIT_DEDUPE_MAX_KEYS) {
      const oldest = this.#audited.keys().next();
      if (oldest.done === true) break;
      this.#audited.delete(oldest.value);
    }
    return true;
  }

  async admit(sweep: string, tenantId: string): Promise<SweepDecision> {
    const spec = this.#spec(sweep);
    const decision = await this.#decide(spec, tenantId);
    if (decision.kind === "exclude") await this.#recordExclusion(sweep, spec, tenantId, decision.code);
    return decision;
  }

  async plan(sweep: string, legacyTenantIds: readonly string[]): Promise<SweepPlan> {
    const spec = this.#spec(sweep);
    const targets: string[] = [];
    const excluded: Array<{ tenant_id: string; code: SweepExclusionCode }> = [];
    const unavailable: string[] = [];
    let auditFailed = 0;
    for (const tenantId of legacyTenantIds) {
      const decision = await this.#decide(spec, tenantId);
      if (decision.kind === "include") {
        targets.push(tenantId);
      } else if (decision.kind === "exclude") {
        excluded.push({ tenant_id: tenantId, code: decision.code });
        // `observe` endrer aldri utfallet: tenanten blir i listen. `enforce` fjerner den.
        if (this.mode === "observe") targets.push(tenantId);
        if (!(await this.#recordExclusion(sweep, spec, tenantId, decision.code))) auditFailed += 1;
      } else {
        unavailable.push(tenantId);
        targets.push(tenantId);
      }
    }
    if (excluded.length > 0 || unavailable.length > 0 || auditFailed > 0) {
      this.#log({ msg: "org_runtime_fanout_planned", sweep, mode: this.mode, listed: legacyTenantIds.length, included: targets.length - (this.mode === "observe" ? excluded.length : 0) - unavailable.length, excluded: excluded.length, unavailable: unavailable.length, audit_failed: auditFailed });
    }
    return { sweep, mode: this.mode, targets, excluded, unavailable };
  }
}

/** Bygger runtime-objektet (wiring-modulen i del b kaller denne; testene gjør det samme). Kaster `OrgRuntimeConfigError` ved ugyldig konfigurasjon (modus, miljø, owner_tenants, cache). */
export function createOrgRuntime(deps: OrgRuntimeDeps): OrgRuntime & OrgRuntimeEgress {
  return new OrgRuntimeImpl(deps);
}
