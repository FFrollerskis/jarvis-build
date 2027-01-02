import type pg from "pg";
import { empirePossessionSigningBytes } from "@jarvis/empire";
import type { IdentityContext } from "@jarvis/contracts";
import { KillSwitch, resolveAuthorityMode } from "../../../policy/src/index.ts";
import { ownerStepUpDenial } from "../../../tool-gateway/src/class-d-pipeline.ts";
import { createEmpireService, type EmpireAuthority, type EmpireCaller, type EmpireGrant, type EmpireService, type NavigateOutcome } from "../../src/index.ts";
import { TEST_CATALOG, seedBusiness, type TierDb } from "./db.ts";
import { seedHome, seedSession, signBytes, type DeviceKeys, type SeededSession } from "./empire-fixtures.ts";

/**
 * WP-MCE2: en liten verden for tjeneste-testene: eierens hjemtenant, en eiersesjon, noen virksomheter, en ekte nødbrems (`KillSwitch`) og en autoritetsport bygd av de EKTE mekanismene (`resolveAuthorityMode`,
 * `ownerStepUpDenial`). Klokken kan forskyves, så utløp kan testes uten venting. Identifikatorene er syntetiske.
 */
export interface World {
  readonly home: string;
  readonly owner: string;
  readonly device: string;
  readonly session: SeededSession;
  readonly caller: EmpireCaller;
  readonly entities: readonly string[];
  readonly killSwitch: KillSwitch;
  readonly service: EmpireService;
  readonly authority: EmpireAuthority;
  /** Forskyver tjenestens klokke (ms). */
  shiftClock(ms: number): void;
  now(): number;
  newService(overrides?: Partial<{ authority: EmpireAuthority; home: string }>): EmpireService;
  callerFor(session: SeededSession, overrides?: Partial<IdentityContext>): EmpireCaller;
  issue(ids?: readonly string[], caller?: EmpireCaller): Promise<EmpireGrant>;
  proofFor(grant: EmpireGrant, options?: { keys?: DeviceKeys; presentedAt?: number }): { signature: string; presented_at: string };
  navigate(grant: EmpireGrant, options?: { keys?: DeviceKeys; presentedAt?: number; caller?: EmpireCaller; service?: EmpireService }): Promise<NavigateOutcome>;
}

export function authorityFor(owner: string, home: string, killSwitch: KillSwitch, extraTenants: readonly string[] = []): EmpireAuthority {
  return {
    isOwner: (identity) => resolveAuthorityMode({ owner_person_id: owner, owner_tenants: [home, ...extraTenants] }, identity) === "SOVEREIGN",
    stepUpDenial: (identity) => ownerStepUpDenial(identity),
    killSwitchActive: () => killSwitch.isActiveDurable()
  };
}

export async function createWorld(db: TierDb, label: string, options: { entities?: number; join?: boolean } = {}): Promise<World> {
  const home = `t-${label}-h`;
  const owner = `p-${label}-o`;
  const device = `d-${label}-1`;
  await seedHome(db.adminPool, home, owner);
  const entities: string[] = [];
  for (let i = 1; i <= (options.entities ?? 2); i += 1) {
    const entity = `t-${label}-e${i}`;
    await seedBusiness(db.adminPool, entity, owner);
    entities.push(entity);
  }
  const session = await seedSession(db.adminPool, { home, person: owner, device });
  const killSwitch = new KillSwitch(db.adminPool, { owner_person_id: owner });
  const authority = authorityFor(owner, home, killSwitch);
  let offset = 0;
  const now = (): number => Date.now() + offset;
  const newService = (overrides: Partial<{ authority: EmpireAuthority; home: string }> = {}): EmpireService =>
    createEmpireService({ pool: db.appPool, catalog: TEST_CATALOG, authority: overrides.authority ?? authority, home_tenant_id: overrides.home ?? home, now });
  const service = newService();
  const callerFor = (from: SeededSession, overrides: Partial<IdentityContext> = {}): EmpireCaller => ({ identity: { ...from.identity, ...overrides }, session_grant_id: from.session_grant_id });
  const caller = callerFor(session);
  const world: World = {
    home,
    owner,
    device,
    session,
    caller,
    entities,
    killSwitch,
    service,
    authority,
    shiftClock: (ms) => {
      offset += ms;
    },
    now,
    newService,
    callerFor,
    async issue(ids = entities, by = caller) {
      const issued = await service.issueGrant(by, { entity_ids: ids });
      if (!issued.ok) throw new Error(`utstedelse avvist: ${issued.reason}`);
      return issued.grant;
    },
    proofFor(grant, proofOptions = {}) {
      const presentedAt = new Date(proofOptions.presentedAt ?? now()).toISOString();
      const bytes = empirePossessionSigningBytes({ jti: grant.jti, device_key_id: grant.device_key_id, session_id: grant.session_id, entity_set_hash: grant.entity_set_hash, presented_at: presentedAt });
      return { signature: signBytes(proofOptions.keys ?? session.keys, bytes), presented_at: presentedAt };
    },
    async navigate(grant, navigateOptions = {}) {
      const proof = world.proofFor(grant, navigateOptions);
      return (navigateOptions.service ?? service).navigate(navigateOptions.caller ?? caller, { grant, proof });
    }
  };
  if (options.join !== false) {
    for (const entity of entities) {
      const added = await service.addEntity(caller, { entity_id: entity });
      if (!added.ok) throw new Error(`innmelding avvist: ${added.reason}`);
    }
  }
  return world;
}

/** En pool som kjører `action` ÉN gang, rett før den første spørringen `matches` treffer: for å prøve vinduet mellom to kontroller. `fired()` sier om kroken ble truffet. */
export function hookedPool(pool: pg.Pool, matches: (sql: string) => boolean, action: () => Promise<void>): { pool: pg.Pool; fired: () => boolean } {
  let fired = false;
  const bound = (target: object, value: unknown): unknown => (typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value);
  const hooked = new Proxy(pool, {
    get(target, prop) {
      if (prop !== "connect") return bound(target, (target as unknown as Record<string | symbol, unknown>)[prop]);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(inner, name) {
            if (name !== "query") return bound(inner, (inner as unknown as Record<string | symbol, unknown>)[name]);
            return async (...args: unknown[]) => {
              if (!fired && matches(String(args[0]))) {
                fired = true;
                await action();
              }
              return (inner as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query(...args);
            };
          }
        });
      };
    }
  });
  return { pool: hooked, fired: () => fired };
}

/** Reduserer enhetens tillit slik tjenestestien gjør (databasevakten krever tillatelsen). */
export async function limitDevice(db: TierDb, device: string, owner: string): Promise<void> {
  const client = await db.adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.device_trust_change', 'on', true)");
    await client.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_changed_by = $2, trust_reason_code = 'owner_downgraded' WHERE device_id = $1", [device, `person:${owner}`]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Revisjonsradene (type, beslutning, årsak, handling, nyttelast) i en tenant, eldste først. */
export async function auditRows(db: TierDb, tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; action: string | null; payload: Record<string, unknown>; person_id: string }>> {
  const result = await db.adminPool.query("SELECT decision, reason, action, payload, person_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type]);
  return result.rows;
}

export async function grantRow(db: TierDb, jti: string): Promise<{ consumed_at: Date | null; revoked_at: Date | null } | undefined> {
  const result = await db.adminPool.query("SELECT consumed_at, revoked_at FROM empire_sessions WHERE jti = $1", [jti]);
  return result.rows[0];
}
