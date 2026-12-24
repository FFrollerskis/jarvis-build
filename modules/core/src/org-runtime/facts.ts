import type pg from "pg";
import { ORG_OWNERSHIP_RELATIONS, isOrgLifecycleState, isVaultEnvironment, type OrgOwnershipRelation, type VaultEnvironment } from "@jarvis/contracts";
import { PgConnectionReader } from "../connections/store.ts";
import { decideFromRegistryRead, readRegistryForCall } from "../connections/gate.ts";
import type { ConnectionReader } from "../connections/types.ts";
import { withTenantTransaction } from "../db/pool.ts";
import { findExternalOwnerTenants } from "../services/org-profile.ts";
import type { OrgProfileFacts, SweepConnectionFacts } from "./decision.ts";
import { ORG_FACTS_TIMEOUT_MS, assertOrgFactsTimeout, boundedFactsRead, orgFactsDbLimits, timeboxedPool } from "./timebox.ts";

/**
 * WP-MC9 del a (A2): FAKTALESING per tenant under RLS. Alt leses som runtime-rollen (NOSUPERUSER/NOBYPASSRLS) i tenantens EGEN kontekst (`withTenantTransaction`): en org sine fakta leses aldri i en annen orgs kontekst, og planleggeren kan aldri se mer enn
 * orgen selv ville sett. Ingen ny SECURITY DEFINER-funksjon og ingen migrasjon: tenant-arten (`tenants.kind`, SELECT-grant og policy `tenants_self`) og profilen (`organizations`, som `findExternalOwnerTenants`) leses per tenant; connections leses med MC6a sin EGEN leser og
 * avgjørelse (`readRegistryForCall` + `decideFromRegistryRead`), ikke ved at denne filen tolker `status` selv.
 *
 * Lesefeil KASTES (aldri tolket som «ingen funn»): planleggeren gjør dem om til `unavailable` (fail closed). Ukjente verdier i en rad (en tenant-art eller en relasjon utenfor de lukkede listene) kastes også.
 *
 * TIDSGRENSER (fiksrunde 1, F1; se `timebox.ts`): hver av de tre lesingene er avgrenset av en ytre grense (`ORG_FACTS_TIMEOUT_MS`, standard 5 s, injiserbar 1..60000 ms) som også dekker ventetid på en pooltilkobling, og alle transaksjoner åpnes via en tidsboksed pool der Postgres selv avbryter
 * en setning som venter på en lås (`lock_timeout`) eller går for lenge (`statement_timeout`). Feilen er den typede `OrgFactsTimeoutError` (`org_facts_timeout`). En injisert `ConnectionReader` (testene) bruker sin egen pool: der gjelder kun den ytre grensen.
 */
export interface OrgBaseFacts {
  readonly tenant_kind: "business" | "other";
  readonly profile: OrgProfileFacts | null;
}

export interface ConnectionFactsQuery {
  readonly tenant_id: string;
  readonly environment: VaultEnvironment;
  readonly connector_ids: readonly string[];
  readonly now: Date;
}

/** Porten planleggeren leser faktaene gjennom (testene kan bytte den; produksjon bruker `PgOrgFactsReader`). */
export interface OrgFactsReader {
  readOrg(tenantId: string): Promise<OrgBaseFacts>;
  readExternalOwnerTenants(ownerTenants: readonly string[]): Promise<readonly string[]>;
  readConnections(query: ConnectionFactsQuery): Promise<SweepConnectionFacts>;
}

function isOwnershipRelation(value: unknown): value is OrgOwnershipRelation {
  return typeof value === "string" && (ORG_OWNERSHIP_RELATIONS as readonly string[]).includes(value);
}

export interface PgOrgFactsReaderOptions {
  /** Tidsgrensen per lesing i ms (heltall 1..60000; standard `ORG_FACTS_TIMEOUT_MS`). Ugyldig verdi kaster `OrgFactsConfigError("timeout_invalid")`. Testene bruker 200-300 ms. */
  readonly timeoutMs?: number;
}

export class PgOrgFactsReader implements OrgFactsReader {
  private readonly timeoutMs: number;
  /** Poolen ALLE lesingene åpner transaksjoner gjennom: serveren avbryter låsventing/langvarige setninger (`timebox.ts`). */
  private readonly pool: pg.Pool;
  private readonly connections: ConnectionReader;

  /** `connections` er MC6a-leseren (standard: `PgConnectionReader` over den tidsboksede poolen); en injisert leser bruker sin egen pool og er kun avgrenset av den ytre grensen. */
  constructor(pool: pg.Pool, connections?: ConnectionReader, options: PgOrgFactsReaderOptions = {}) {
    const timeoutMs = options.timeoutMs ?? ORG_FACTS_TIMEOUT_MS;
    assertOrgFactsTimeout(timeoutMs);
    this.timeoutMs = timeoutMs;
    this.pool = timeboxedPool(pool, orgFactsDbLimits(timeoutMs));
    this.connections = connections ?? new PgConnectionReader(this.pool);
  }

  async readOrg(tenantId: string): Promise<OrgBaseFacts> {
    return boundedFactsRead(this.timeoutMs, () => withTenantTransaction(this.pool, tenantId, async (client) => {
      const tenant = await client.query("SELECT kind FROM tenants WHERE tenant_id = $1", [tenantId]);
      // Ingen rad (tenanten er borte eller ikke synlig) eller en ukjent art er ALDRI «personlig tenant, ta med»: det kastes.
      const kind = (tenant.rows[0] as { kind: unknown } | undefined)?.kind;
      if (kind !== "business" && kind !== "person") throw new Error("org_facts_tenant_unreadable");
      const org = await client.query("SELECT ownership_relation, lifecycle_state FROM organizations WHERE tenant_id = $1", [tenantId]);
      const row = org.rows[0] as { ownership_relation: unknown; lifecycle_state: unknown } | undefined;
      const tenantKind = kind === "business" ? "business" : "other";
      if (row === undefined) return { tenant_kind: tenantKind, profile: null };
      if (!isOwnershipRelation(row.ownership_relation) || !isOrgLifecycleState(row.lifecycle_state)) throw new Error("org_facts_profile_invalid");
      return { tenant_kind: tenantKind, profile: { ownership_relation: row.ownership_relation, lifecycle_state: row.lifecycle_state } };
    }));
  }

  /** PCF-3-02: hvilke av prosessens owner_tenants som er EKSTERNE (`findExternalOwnerTenants`; en databasefeil kastes). */
  async readExternalOwnerTenants(ownerTenants: readonly string[]): Promise<readonly string[]> {
    return boundedFactsRead(this.timeoutMs, () => findExternalOwnerTenants(this.pool, ownerTenants));
  }

  /**
   * V3/per_org: MC6a sin egen avgjørelse for sveipets connectorer i prosessmiljøet, klasse A, `person_id: "system"` (delegerte rader er aldri kandidater for `system`). `legacy` = ingen registrert rad, `allow` = en registrert og brukbar rad, `deny` = deny-wins.
   * En ugyldig rad blir et avslag i selve avgjørelsen (fail closed); en lesefeil kastes.
   */
  async readConnections(query: ConnectionFactsQuery): Promise<SweepConnectionFacts> {
    if (!isVaultEnvironment(query.environment)) throw new Error("org_facts_environment_invalid");
    const environment = query.environment;
    return boundedFactsRead(this.timeoutMs, async () => {
      const read = await readRegistryForCall(this.connections, { tenant_id: query.tenant_id, environment, connector_ids: query.connector_ids, person_id: "system" });
      const decision = decideFromRegistryRead(read, { action_class: "A", person_id: "system", now: query.now });
      if (decision.kind === "legacy") return { kind: "legacy" } as const;
      if (decision.kind === "allow") return { kind: "allow" } as const;
      return { kind: "deny", code: decision.code } as const;
    });
  }
}

/**
 * Liten tidsbegrenset cache med størrelsestak (FIFO: den eldste innsettingen kastes først). `ttlMs` 0 = ingen cache. En oppføring regnes som utløpt når alderen er >= TTL, og også når klokken har gått BAKOVER (negativ alder): en bufret
 * oppføring lever aldri lenger enn TTL, heller ikke ved en klokkejustering. Ingen timer; opprydding skjer kun ved innsetting og oppslag.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { readonly at: number; readonly value: V }>();

  constructor(private readonly ttlMs: number, private readonly maxEntries: number, private readonly nowMs: () => number) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    const age = this.nowMs() - entry.at;
    if (age < 0 || age >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    if (this.ttlMs <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { at: this.nowMs(), value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
