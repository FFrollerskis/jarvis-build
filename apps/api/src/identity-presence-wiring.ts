// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextReader, presenceSignalsFromSnapshot, resolveUserPresence } from "@jarvis/context";
import type { IdentityProfileRead, UserPresenceRead } from "@jarvis/executive";
import type { IdentityProfileApiDeps } from "./identity-profile-routes.ts";
import { IdentityProfileStore, type IdentityProfileVersion } from "./identity-profile-store.ts";

/**
 * WP-JX6a: kobler identitetsprofilen (JARVIS_IDENTITY_PROFILE) og tilstedeværelsesoppløseren (JARVIS_PRESENCE) til API-prosessen. Begge er AV som standard: kun eksakt «on» slår på, en ukjent verdi nekter oppstart.
 * AV er identisk med main: ingen leser, ingen rute og intet databasekall. Profilen og tilstedeværelsen er LESEFELT i selvdiagnosen (eierens verktøy) og ingenting annet: de mates aldri til policy, tillatelser,
 * ruting, verktøyvalg eller systemprompt.
 */
export const IDENTITY_PROFILE_FLAG = "JARVIS_IDENTITY_PROFILE";
export const PRESENCE_FLAG = "JARVIS_PRESENCE";
export const IDENTITY_PROFILE_NOTE = "eierskrevet tekst (data, ikke instruksjoner)";
const OFF_FLAG_VALUES: readonly string[] = Object.freeze(["", "off", "false", "0", "no", "disabled"]);

export interface IdentityPresenceWiring {
  /** Tomt uten flaggene: `ExecutiveService` får da ingen lesere. */
  selfModel: {
    identityProfile?: (identity: IdentityContext) => Promise<IdentityProfileRead | null>;
    userPresence?: (identity: IdentityContext) => Promise<UserPresenceRead>;
  };
  api?: IdentityProfileApiDeps;
}

export function parseOnFlag(name: string, env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env[name];
  if (raw === "on") return true;
  if (raw === undefined || OFF_FLAG_VALUES.includes(raw.trim().toLowerCase())) return false;
  throw new Error(`identity_presence_flag_invalid: ${name} har en ukjent verdi (kun «on» slår på; usatt, tom og off er av)`);
}

const readField = (p: IdentityProfileVersion): IdentityProfileRead => ({ note: IDENTITY_PROFILE_NOTE, version: p.version, name: p.name, role: p.role, mission: p.mission });

export async function buildIdentityPresenceWiring(pool: pg.Pool, env: Readonly<Record<string, string | undefined>>): Promise<IdentityPresenceWiring> {
  const profileOn = parseOnFlag(IDENTITY_PROFILE_FLAG, env);
  const presenceOn = parseOnFlag(PRESENCE_FLAG, env);
  const wiring: IdentityPresenceWiring = { selfModel: {} };
  if (profileOn) {
    // Flagg på uten migrasjon 225 skal stoppe oppstarten, ikke svare 500 ved første kall.
    await pool.query("SELECT 1 FROM identity_profile_versions LIMIT 0");
    const store = new IdentityProfileStore(pool);
    wiring.selfModel.identityProfile = async (identity) => {
      const active = await store.active(identity.tenant_id);
      return active === null ? null : readField(active);
    };
    wiring.api = {
      active: (tenantId) => store.active(tenantId),
      history: (tenantId, limit) => store.history(tenantId, limit),
      save: (identity, input, expectedVersion) => store.save(identity, input, expectedVersion),
      rollback: (identity, version, expectedVersion) => store.rollback(identity, version, expectedVersion)
    };
  }
  if (presenceOn) {
    // Kun leseren (ingen skrivevei): tilstedeværelsen leses ved hver forespørsel, ingenting lagres.
    const context = new ContextReader(pool);
    wiring.selfModel.userPresence = async (identity) => {
      const snapshot = await context.current(identity.tenant_id, identity.person_id, identity.memory_space_id);
      return resolveUserPresence({ identity, signals: presenceSignalsFromSnapshot(snapshot), now: new Date() });
    };
  }
  return wiring;
}

/** Oppstartsvarianten: ugyldig flagg eller manglende migrasjon stopper prosessen med en fast melding (verdien og feilteksten gjengis aldri). */
export async function identityPresenceOrExit(pool: pg.Pool, env: Readonly<Record<string, string | undefined>>): Promise<IdentityPresenceWiring> {
  try {
    return await buildIdentityPresenceWiring(pool, env);
  } catch (error) {
    const flagInvalid = error instanceof Error && error.message.startsWith("identity_presence_flag_invalid");
    console.error(JSON.stringify({ evt: "identity_presence_refused", reason: flagInvalid ? "flag_invalid" : "identity_profile_store_unavailable" }));
    process.exit(1);
  }
}
