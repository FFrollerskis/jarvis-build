import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { AuthStrength, IdentityContext, IdpHealthSource, IdpHealthState, PolicyVersionSource, StepUpBindingMode, SwitchStepUpMode } from "@jarvis/contracts";
import {
  DeviceService, IdentityService, OrgSessionService, SessionGrantService, SessionService, createPool, fingerprintPem, runMigrations, withTenantTransaction,
  type OrgSessionServiceDeps, type SessionGrantServiceOptions, type VerifiedSessionGrant
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC3 fiks-runde 1: felles DB-sele og fixturer for de nye org-sesjonstestene (embedded Postgres; runtime-rollen er et NOSUPERUSER/NOBYPASSRLS-medlem av `jarvis_app`, slik at RLS og tabellrettigheter gjelder som i drift).
 * Alt er sammensatt ved kjøring (nøkler, id-er); ingen faste verdier som ligner hemmeligheter. Kun testhjelper.
 */
export interface Mc3Db {
  admin: pg.Pool;
  app: pg.Pool;
  port: number;
  stop(): Promise<void>;
}

export async function startMc3Db(prefix: string, adminMax = 6): Promise<Mc3Db> {
  const dir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: adminMax });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  const role = `jarvis_${prefix.replace(/[^a-z0-9]/g, "_")}_rt`;
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${role}`);
  const app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: role, password: "pw2" });
  app.on("error", () => undefined);
  return {
    admin,
    app,
    port: leased.port,
    stop: async () => {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}

export const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Step-up er oppfylt for en signert kilde (samme forenkling som resten av MC-3-testene; selve regelen er `ownerStepUpDenial` i Tool Gateway). */
export const stepUpSatisfied = (identity: IdentityContext): boolean => identity.auth_strength === "signed";

export interface Org { tenant: string; kind: "business" | "person"; device: string; session: string }
export interface Cast { person: string; pem: string; fingerprint: string; orgs: Org[] }

export interface OrgOpts {
  kind?: "business" | "person";
  status?: string;
  validFrom?: string;
  validTo?: string;
  profile?: { relation?: "owner_controlled" | "external"; tier?: string | null; lifecycle?: string } | null;
  /** Rollene på medlemskapet (typede). */
  roles?: string[];
  /** Enhet i organisasjonen med SAMME nøkkel som personens kildeenhet (standard), en ANNEN nøkkel (`other`), tilbakekalt (`revoked`) eller ingen (`none`). */
  device?: "same" | "other" | "revoked" | "none";
  /** Enhetstype (WP-S1), satt ved opprettelsen. */
  deviceKind?: string;
  /** Fast tenant-id (ellers `t-<prefiks>-<løpenummer>`). */
  tenantId?: string;
  name?: string;
}

export interface Services { grants: SessionGrantService; sessions: SessionService; devices: DeviceService; identity: IdentityService; orgs: OrgSessionService }
export interface ServiceOpts {
  idp?: IdpHealthState;
  idpSource?: IdpHealthSource;
  policy?: PolicyVersionSource;
  mode?: SwitchStepUpMode;
  binding?: StepUpBindingMode;
  grantOpts?: Partial<SessionGrantServiceOptions>;
  orgOpts?: Partial<OrgSessionServiceDeps>;
  /** Pool som `OrgSessionService` bruker (standard: `db.app`); lar en test telle forbindelser/spørringer. */
  orgPool?: pg.Pool;
}

export interface Fixtures {
  newCast(): Promise<Cast>;
  addOrg(cast: Cast, opts?: OrgOpts): Promise<Org>;
  services(opts?: ServiceOpts): Services;
  sourceGrant(svc: Services, cast: Cast, source: Org, strength?: AuthStrength, nowMs?: number): Promise<{ token: string; identity: IdentityContext; grant: VerifiedSessionGrant }>;
  auditRows(tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; session_id: string | null; device_id: string | null }>>;
  count(sql: string, params: unknown[]): Promise<number>;
  next(): number;
}

export function mc3Fixtures(db: Mc3Db, prefix: string): Fixtures {
  let seq = 0;
  const { admin, app } = db;
  const next = (): number => {
    seq += 1;
    return seq;
  };

  async function newCast(): Promise<Cast> {
    const n = next();
    const person = `p-${prefix}-${n}`;
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    const pem = pemOf(generateKeyPairSync("ed25519"));
    return { person, pem, fingerprint: fingerprintPem(pem), orgs: [] };
  }

  async function addOrg(cast: Cast, opts: OrgOpts = {}): Promise<Org> {
    const n = next();
    const tenant = opts.tenantId ?? `t-${prefix}-${n}`;
    const kind = opts.kind ?? "business";
    const device = `d-${prefix}-${n}`;
    const session = `sess-${prefix}-${n}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, $3)", [tenant, opts.name ?? `Org ${n}`, kind]);
    const status = opts.status ?? "active";
    const reason = status === "suspended" || status === "revoked" ? "'test'" : "NULL";
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason, valid_from, valid_to) VALUES ($1, $2, 'member', $3, ${reason}, ${opts.validFrom ?? "NULL"}, ${opts.validTo ?? "NULL"})`, [cast.person, tenant, status]);
    if (opts.roles !== undefined) await admin.query("UPDATE person_tenants SET org_roles = $3 WHERE person_id = $1 AND tenant_id = $2", [cast.person, tenant, opts.roles]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-x`, tenant, kind === "business" ? "business" : "personal"]);
    const deviceMode = opts.device ?? "same";
    if (deviceMode !== "none") {
      const pem = deviceMode === "other" ? pemOf(generateKeyPairSync("ed25519")) : cast.pem;
      const kindColumns = opts.deviceKind === undefined ? "" : ", device_kind, device_kind_source";
      const kindValues = opts.deviceKind === undefined ? "" : ", $5, 'trusted_provisioning'";
      await admin.query(`INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at${kindColumns}) VALUES ($1, $2, $3, 'web', $4, ${deviceMode === "revoked" ? "now()" : "NULL"}${kindValues})`, [device, tenant, cast.person, pem, ...(opts.deviceKind === undefined ? [] : [opts.deviceKind])]);
    }
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [session, tenant, cast.person, device]);
    if (opts.profile !== null && opts.profile !== undefined) {
      await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, security_tier, lifecycle_state) VALUES ($1, $2, $2, $3, $4, $5)", [`org-${tenant}`, tenant, opts.profile.relation ?? "owner_controlled", opts.profile.tier ?? null, opts.profile.lifecycle ?? "active"]);
    }
    const org: Org = { tenant, kind, device, session };
    cast.orgs.push(org);
    return org;
  }

  function services(opts: ServiceOpts = {}): Services {
    const idpHealth: IdpHealthSource | undefined = opts.idpSource ?? (opts.idp !== undefined ? { current: () => opts.idp as IdpHealthState } : undefined);
    const grants = new SessionGrantService(app, {
      orgSessions: true,
      ...(idpHealth !== undefined ? { idpHealth } : {}),
      ...(opts.policy !== undefined ? { policyVersion: opts.policy } : {}),
      ...(opts.grantOpts ?? {})
    });
    const sessions = new SessionService(app);
    const devices = new DeviceService(app);
    const identity = new IdentityService(app, { membershipV2: true });
    const orgs = new OrgSessionService({
      pool: opts.orgPool ?? app, devices, sessions, identity, grants, switchStepUp: opts.mode ?? "default", channelBindingMode: opts.binding ?? "observe", stepUpSatisfied, ...(opts.orgOpts ?? {})
    });
    return { grants, sessions, devices, identity, orgs };
  }

  /** Utsteder et kilde-grant i `source` (med den gitte styrken) og verifiserer det, så testene bruker nøyaktig det `resolveFromGrant` gir. */
  async function sourceGrant(svc: Services, cast: Cast, source: Org, strength: AuthStrength = "signed", nowMs = Date.now()): Promise<{ token: string; identity: IdentityContext; grant: VerifiedSessionGrant }> {
    const space = source.kind === "business" ? "business" : "personal";
    const issued = await withTenantTransaction(app, source.tenant, (client) => svc.grants.issueOn(client, {
      tenant_id: source.tenant, person_id: cast.person, device_id: source.device, session_id: source.session, memory_space: space, channel: "web", auth_strength: strength, device_key_fingerprint: cast.fingerprint
    }, nowMs));
    const verified = await svc.grants.verify(issued.grant_token, nowMs);
    if (!verified.ok) throw new Error(`source_grant_invalid:${verified.reason}`);
    const identity = svc.identity.buildContext({ person_id: cast.person, tenant_id: source.tenant, memory_space: space, session_id: source.session, device_id: source.device, channel: "web", auth_strength: strength });
    return { token: issued.grant_token, identity, grant: verified.grant };
  }

  const count = async (sql: string, params: unknown[]): Promise<number> => (await admin.query(sql, params)).rows[0].n as number;
  const auditRows = async (tenant: string, type: string) =>
    (await admin.query("SELECT decision, reason, payload, person_id, session_id, device_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows as Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; session_id: string | null; device_id: string | null }>;

  return { newCast, addOrg, services, sourceGrant, auditRows, count, next };
}

/**
 * Aktive medlemskap for `person` i `count` ekstra organisasjoner uten enhet, sesjon og profil (kun det en medlemskapsliste leser: tenant og aktivt medlemskap), i to setninger. En rad-for-rad-oppbygging med `addOrg` koster fem spørringer pr organisasjon, så et
 * arrange med rundt hundre organisasjoner er lastfølsomt. Id-ene er `<prefiks>000`, `<prefiks>001`, ... (tresifret, så de sorterer som de er laget); de returneres.
 */
export async function addBulkMembers(db: Mc3Db, person: string, prefix: string, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, (_unused, index) => `${prefix}${String(index).padStart(3, "0")}`);
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) SELECT t, 'Fyll', 'business' FROM unnest($1::text[]) AS t", [ids]);
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) SELECT $1, t, 'member', 'active' FROM unnest($2::text[]) AS t", [person, ids]);
  return ids;
}
