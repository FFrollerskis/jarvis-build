import { PgScopeResolver } from "../../src/scope-resolver.ts";
import type { RegistryClock } from "../../src/ports.ts";
import type { ExportDeps } from "../../src/reader.ts";
import { registerVersion, type RegisterRequest, type RegisterResult, type RegistryWriteDeps } from "../../src/service.ts";
import { seedTenants, startRegistryDb, type RegistryDb } from "./db.ts";
import { NOW, type Raw } from "./fixtures.ts";

/**
 * WP-EX0b: felles harness for registerets tester: ekte embedded Postgres med alle migrasjoner, to tenanter (A og B) med hver sin person, en fast klokke og de ekte tjenestene (skrivetjeneste, leser, Pg-scope-resolver) mot `appPool`
 * (jarvis_app, slik runtime kjører).
 */
export const T_A = "tenant-a";
export const T_B = "tenant-b";
export const P_A = "person-a";
export const P_B = "person-b";

export interface Harness {
  readonly db: RegistryDb;
  readonly clock: RegistryClock;
  readonly scopes: PgScopeResolver;
  readonly write: RegistryWriteDeps;
  readonly read: ExportDeps;
  stop(): Promise<void>;
}

export const fixedClock: RegistryClock = Object.freeze({ now: () => new Date(NOW.getTime()) });

export async function startHarness(prefix = "ex0b"): Promise<Harness> {
  const db = await startRegistryDb(prefix);
  await seedTenants(db.adminPool, [
    { tenant_id: T_A, person_id: P_A },
    { tenant_id: T_B, person_id: P_B }
  ]);
  const scopes = new PgScopeResolver(db.appPool);
  return {
    db,
    clock: fixedClock,
    scopes,
    // WP-EX4: verifikasjonen er AV i disse testene (slik flagget står som standard); `verification-gate.test.ts` dekker PÅ.
    write: { pool: db.appPool, scopes, clock: fixedClock, verification: "off" },
    read: { pool: db.appPool, clock: fixedClock, verification: "off" },
    stop: () => db.stop()
  };
}

export const actorOf = (person: string = P_A): { person_id: string; source: string } => ({ person_id: person, source: "test" });

/** Bare skrivetjenesten, mot en ALLEREDE migrert database (flytsuiter med egen database og en kjørende prosess ved siden av). */
export const writeDepsOn = (appPool: RegistryDb["appPool"]): Pick<Harness, "write"> => ({ write: { pool: appPool, scopes: new PgScopeResolver(appPool), clock: fixedClock, verification: "off" } });

/** Registrerer et utkast og krever at det går bra (feil gir en tydelig feilmelding med den lukkede koden). */
export async function registerOk(h: Pick<Harness, "write">, tenant: string, draft: Raw, over: Partial<RegisterRequest> = {}): Promise<Extract<RegisterResult, { ok: true }>> {
  const r = await registerVersion(h.write, { tenant_id: tenant, draft, ...actorOf(), ...over });
  if (!r.ok) throw new Error(`register failed: ${r.code}${r.detail === null ? "" : `:${r.detail}`}`);
  return r;
}
