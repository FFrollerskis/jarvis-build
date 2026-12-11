import type pg from "pg";
import type { ConnectionRow } from "@jarvis/contracts";
import { ConnectionRegistry, ProviderVerificationService, type ConnectionInvalidReport, type ConnectionInvalidator } from "../../src/index.ts";
import { startMc3Db, type Mc3Db } from "./wpmc3-fix1-db.ts";
import { RecordingConnectionSignalSink, testCatalog } from "./connections-fakes.ts";

/**
 * WP-MC6a: felles DB-oppsett for gate-, leverandørverifiserings-, sveip-, poller- og EV-17-testene (embedded Postgres via `startMc3Db`). Alt er sammensatt ved kjøring (id-er, labels); ingen faste verdier som ligner hemmeligheter.
 * Kun testhjelper (ligger under `test/support/`, ikke i `src/` og ikke i barrelen `@jarvis/core/testing`).
 */
export const ACTOR = "person:owner-1";
export type Reg = Record<string, unknown>;

const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";

export class ConnectionsKit {
  readonly db: Mc3Db;
  readonly signals = new RecordingConnectionSignalSink();
  readonly invalidReports: ConnectionInvalidReport[] = [];
  registry!: ConnectionRegistry;
  providers!: ProviderVerificationService;
  /** Klokken tjenestene bruker (flyttes av testene; gatewaytestene bruker egne klokker der det trengs). */
  clock = new Date();
  private seq = 0;
  private personSeq = 0;

  private constructor(db: Mc3Db) {
    this.db = db;
  }

  /** Starter databasen, oppretter tenantene (med organisasjonsrad) og tjenestene. */
  static async start(prefix: string, tenants: readonly string[], options: { invalidator?: ConnectionInvalidator } = {}): Promise<ConnectionsKit> {
    const kit = new ConnectionsKit(await startMc3Db(prefix));
    for (const tenant of tenants) await kit.addTenant(tenant);
    kit.registry = new ConnectionRegistry(kit.db.admin, {
      catalog: testCatalog(), signals: kit.signals, now: () => kit.clock, onInvalid: (r) => void kit.invalidReports.push(r), ...(options.invalidator !== undefined ? { invalidator: options.invalidator } : {})
    });
    kit.providers = new ProviderVerificationService(kit.db.admin, { now: () => kit.clock });
    return kit;
  }

  async stop(): Promise<void> {
    await this.db.stop();
  }

  async addTenant(tenant: string): Promise<void> {
    await this.db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await this.db.admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, $2)", [`org-${tenant}`, tenant]);
  }

  next(): number {
    this.seq += 1;
    return this.seq;
  }

  label(): string {
    return `acct_${this.next()}`;
  }

  srefId(): string {
    const n = this.next();
    return `sref_${"a".repeat(21)}${ALPHA[Math.floor(n / 1024) % 32]}${ALPHA[Math.floor(n / 32) % 32]}${ALPHA[n % 32]}${"a".repeat(2)}`;
  }

  async txn<T>(fn: (c: pg.PoolClient) => Promise<T>, replica = false): Promise<T> {
    const client = await this.db.admin.connect();
    try {
      await client.query("BEGIN");
      if (replica) await client.query("SET LOCAL session_replication_role = replica");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  /** Et medlem av tenanten (status/vindu settes direkte ved INSERT: vakten tillater ikke active -> invited). */
  async member(tenant: string, options: { status?: string; validFrom?: string | null; validTo?: string | null } = {}): Promise<string> {
    this.personSeq += 1;
    const person = `p-${tenant}-${this.personSeq}`;
    const status = options.status ?? "active";
    await this.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await this.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6)", [
      person, tenant, status, status === "suspended" || status === "revoked" ? "test" : null, options.validFrom ?? null, options.validTo ?? null
    ]);
    return person;
  }

  /** Endrer medlemskapets status/vindu direkte (replika-rolle: forbi vaktene; testen styrer fakta). */
  async setMember(person: string, tenant: string, set: { status?: string; validTo?: string | null; validFrom?: string | null }): Promise<void> {
    await this.txn(async (cl) => {
      if (set.status !== undefined) await cl.query("UPDATE person_tenants SET status = $3, status_reason = $4 WHERE person_id = $1 AND tenant_id = $2", [person, tenant, set.status, set.status === "active" ? null : "test"]);
      if (set.validTo !== undefined) await cl.query("UPDATE person_tenants SET valid_to = $3 WHERE person_id = $1 AND tenant_id = $2", [person, tenant, set.validTo]);
      if (set.validFrom !== undefined) await cl.query("UPDATE person_tenants SET valid_from = $3 WHERE person_id = $1 AND tenant_id = $2", [person, tenant, set.validFrom]);
    }, true);
  }

  async setOrgLifecycle(tenant: string, state: string): Promise<void> {
    await this.txn((cl) => cl.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [tenant, state]), true);
  }

  async secretRef(tenant: string, environment = "prod", connector: string | null = null, options: { status?: string } = {}): Promise<string> {
    const id = this.srefId();
    await this.txn(async (cl) => {
      await cl.query(
        `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
         VALUES ($1,$2,$3,'payments',$4,NULL,$5,'B',180,ARRAY['interactive'],'system:test', $6)`,
        [id, tenant, environment, connector, `orgs/${tenant}/${environment}/K_${id.slice(-5).toUpperCase()}`, this.clock.toISOString()]
      );
      await cl.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'active','registered','system:test')", [`se${this.next()}`, tenant, id]);
    });
    if (options.status !== undefined && options.status !== "active") await this.setSecretRefStatus(tenant, id, options.status);
    return id;
  }

  /** Endrer secret_ref-statusen direkte (replika-rolle) for å simulere MC5b-hendelser uten å gå via MC5b-tjenesten. */
  async setSecretRefStatus(tenant: string, id: string, status: string): Promise<void> {
    await this.txn((cl) => cl.query("UPDATE secret_refs SET status = $3 WHERE tenant_id = $1 AND secret_ref_id = $2", [tenant, id, status]), true);
  }

  async setSecretRefRotated(tenant: string, id: string, lastRotatedAt: string): Promise<void> {
    await this.txn((cl) => cl.query("UPDATE secret_refs SET last_rotated_at = $3 WHERE tenant_id = $1 AND secret_ref_id = $2", [tenant, id, lastRotatedAt]), true);
  }

  regInput(over: Reg = {}): Reg {
    return { tenant_id: "tenant-a", environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: this.label(), data_class: "BUSINESS_CONFIDENTIAL", ...over };
  }

  async register(over: Reg = {}): Promise<ConnectionRow> {
    return this.registry.register(this.regInput(over), ACTOR);
  }

  /** En aktiv tilkobling (registrert, verifisert og aktivert; med secret_ref når modusen krever det). */
  async active(over: Reg = {}): Promise<ConnectionRow> {
    const mode = (over["mode"] as string | undefined) ?? "organization_owned";
    const tenant = (over["tenant_id"] as string | undefined) ?? "tenant-a";
    const connector = (over["connector_id"] as string | undefined) ?? "slack";
    const ref = mode === "ai_provider" ? null : await this.secretRef(tenant, (over["environment"] as string | undefined) ?? "prod", connector);
    const row = await this.register({ ...over, ...(ref !== null ? { secret_ref_id: ref } : {}) });
    await this.registry.recordVerification(tenant, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    return (await this.registry.activate(tenant, row.connection_id, ACTOR)).row;
  }

  /** Godkjenner (juridisk + teknisk) alle provider-verifiseringene for (tenant, provider). */
  async passProvider(tenant: string, provider: string, expiresAt: Date | null = null): Promise<void> {
    for (const row of await this.providers.list(tenant, { provider })) {
      if (row.status === "not_started") await this.providers.start(tenant, row.verification_id, ACTOR, null);
      await this.providers.pass(tenant, row.verification_id, ACTOR, `doc:${row.kind}`, expiresAt);
    }
  }

  async auditRows(tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; tool_id: string | null; action: string | null }>> {
    return (await this.db.admin.query("SELECT decision, reason, payload, person_id, tool_id, action FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;
  }

  async auditCount(tenant: string, typePrefix: string): Promise<number> {
    return Number((await this.db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type LIKE $2", [tenant, `${typePrefix}%`])).rows[0]!.n);
  }

  async eventSummaries(id: string, tenant: string): Promise<string[]> {
    return (await this.registry.events(tenant, id)).map((e) => `${e.from_status ?? ""}>${e.to_status}:${e.event_type}:${e.reason_code}`);
  }

  /** Setter en tidskolonne på en rad forbi vaktene (forgiftet tid) for å teste tolerant lesing. */
  async poison(id: string, set: string): Promise<void> {
    await this.txn((cl) => cl.query(`UPDATE service_connections SET ${set} WHERE connection_id = $1`, [id]), true);
  }
}
