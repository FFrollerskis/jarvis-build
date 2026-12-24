import { redactForLog } from "@jarvis/core";
import { OWNER_UI_CONTRACT_VERSION, type OwnerSurface, type OwnerUiApiDeps, type OwnerUiCatalog, type OwnerUiInactiveSurface } from "./contract.ts";
import type { OwnerUiFlags } from "./flags.ts";
import { buildSituationsSurface, type SituationsSurfaceInput } from "./surfaces/situations.ts";

/**
 * WP-UI1 (UI1a): flatekatalogen. Bygges ÉN gang ved oppstart (ren funksjon av flaggene og de monterte domenene) og leveres uendret av `POST /owner/surfaces`; kun `lockdown` leses per forespørsel.
 *
 * SYNLIGHET (L4): en flate står i katalogen KUN når (1) hovedflagget er på OG (2) id-en står i `JARVIS_OWNER_UI_SURFACES` OG (3) domenets ruter er montert. Står id-en på listen men domenet er av, meldes flaten som `inactive`
 * (`domain_disabled`) uten handlinger. Bygger en flate ikke (en rute uten presentasjon, et verktøy uten definisjon), meldes den som `catalog_build_failed` og vises ikke: aldri en halvferdig flate, aldri en handling som svarer 404.
 */
export interface OwnerUiDomainInputs {
  /** `null` = situasjonsrutene er ikke montert (`deps.situationSignals` finnes ikke). */
  readonly situations: SituationsSurfaceInput | null;
}

export interface OwnerUiBuild {
  readonly api: OwnerUiApiDeps;
  /** Flater som ikke bygde (kun avkortede, ufarlige årsaker) - for oppstartsloggen. */
  readonly failed: readonly { readonly id: string; readonly error: string }[];
}

export function buildOwnerUiApi(flags: OwnerUiFlags, inputs: OwnerUiDomainInputs): OwnerUiBuild {
  const surfaces: OwnerSurface[] = [];
  const inactive: OwnerUiInactiveSurface[] = [];
  const failed: { id: string; error: string }[] = [];
  if (!flags.enabled) return { api: { surfaces, inactive }, failed };
  for (const id of flags.surfaces) {
    switch (id) {
      case "situations": {
        if (inputs.situations === null) {
          inactive.push({ id, reason: "domain_disabled" });
          break;
        }
        try {
          surfaces.push(buildSituationsSurface(inputs.situations));
        } catch (err) {
          inactive.push({ id, reason: "catalog_build_failed" });
          failed.push({ id, error: err instanceof Error ? redactForLog(err, 120) : "unknown" });
        }
        break;
      }
    }
  }
  return { api: { surfaces, inactive }, failed };
}

/** Katalogen slik den sendes til eieren. `lockdown` er `true` når nødbremsen er på ELLER ikke kan leses (fail closed). */
export function catalogOf(api: OwnerUiApiDeps, lockdown: boolean): OwnerUiCatalog {
  return { contract_version: OWNER_UI_CONTRACT_VERSION, lockdown, surfaces: api.surfaces, inactive: api.inactive };
}
