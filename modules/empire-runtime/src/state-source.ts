import type pg from "pg";
import type { EntityState, EntityStateSource } from "@jarvis/empire";
import type { ConnectorCapabilityCatalog } from "./inventory.ts";
import { reconcileTier, type TierActor } from "./store.ts";

/** Avstemmingen ved verifikasjon har ingen person bak seg. */
const VERIFICATION_ACTOR: TierActor = Object.freeze({ person_id: "system", source: "api" as const });

/**
 * WP-MCE1: `EntityStateSource` (entitets-ID = tenant-ID) for EmpireGrant-verifikasjonen i del b. Verifikasjonen AVSTEMMER først (`reconcileTier`: første tildeling og tvungen HEVING, aldri senking), så en ny kapabilitet hever nivået og
 * `tier_epoch` i samme øyeblikk den leses (del b sin epokekilde ser det). En virksomhet tas med BARE når inventaret er avklart OG den har en lagret tier-rad: `held_tier` er lagret nivå og `tier_inputs` det levende inventaret, så effektivt
 * nivå er maks(lagret, levende gulv). Alt annet utelates (verifikatoren svarer `entity_unresolved`); en feil i registeret eller forbindelsen kastes (`entity_source_unavailable`).
 * Kalleren (utstederen) er ansvarlig for medlemskap og tilgang til hver entitet.
 */
export function createEntityStateSource(deps: { readonly pool: pg.Pool; readonly catalog: ConnectorCapabilityCatalog; readonly actor?: TierActor }): EntityStateSource {
  const actor = deps.actor ?? VERIFICATION_ACTOR;
  return {
    async statesOf(entityIds: readonly string[]): Promise<ReadonlyMap<string, EntityState>> {
      const states = new Map<string, EntityState>();
      for (const entityId of new Set(entityIds)) {
        const { view } = await reconcileTier(deps.pool, deps.catalog, entityId, actor);
        if (!view.resolved || view.stored === null || view.lifecycle === null || view.inputs === null) continue;
        states.set(entityId, { lifecycle: view.lifecycle, tier_inputs: view.inputs, held_tier: view.stored.tier });
      }
      return states;
    }
  };
}
