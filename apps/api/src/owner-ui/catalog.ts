import { redactForLog } from "@jarvis/core";
import { OWNER_UI_CONTRACT_VERSION, type OwnerSurface, type OwnerUiApiDeps, type OwnerUiCatalog, type OwnerUiInactiveSurface, type OwnerUiSurfaceId } from "./contract.ts";
import type { OwnerUiFlags } from "./flags.ts";
import { buildExperienceSurface } from "./surfaces/experience.ts";
import { buildLedgerSurface } from "./surfaces/ledger.ts";
import { buildSituationsSurface, type SituationsSurfaceInput } from "./surfaces/situations.ts";
import { buildVisionSurface, type VisionSurfaceInput } from "./surfaces/vision.ts";

/**
 * WP-UI1 (UI1a): flatekatalogen. Bygges ÉN gang ved oppstart (ren funksjon av flaggene og de monterte domenene) og leveres uendret av `POST /owner/surfaces`; kun `lockdown` leses per forespørsel.
 *
 * SYNLIGHET (L4): en flate står i katalogen KUN når (1) hovedflagget er på OG (2) id-en står i `JARVIS_OWNER_UI_SURFACES` OG (3) domenets ruter er montert. Står id-en på listen men domenet er av, meldes flaten som `inactive`
 * (`domain_disabled`) uten handlinger. Bygger en flate ikke (en rute uten presentasjon, et verktøy uten definisjon), meldes den som `catalog_build_failed` og vises ikke: aldri en halvferdig flate, aldri en handling som svarer 404.
 */
export interface OwnerUiDomainInputs {
  /** `null` = situasjonsrutene er ikke montert (`deps.situationSignals` finnes ikke). */
  readonly situations: SituationsSurfaceInput | null;
  /** `null`/utelatt = `/vision/*` er ikke montert (`deps.vision` finnes ikke). */
  readonly vision?: VisionSurfaceInput | null;
  /** `true` = `/tool-ledger/*` er montert (`deps.toolLedger`; i drift alltid). Utelatt = ikke montert. */
  readonly ledger?: boolean;
  /** `true` = `/owner/experience-ledger*` er montert (`deps.experienceLedger`, WP-CI1b: kun med `JARVIS_CI_EXPERIENCE=true`). Utelatt = ikke montert. */
  readonly experience?: boolean;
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
  // Domenet av = `domain_disabled` (ingen handlinger); en bygger som kaster = `catalog_build_failed` (aldri en halvferdig flate).
  const build = (id: OwnerUiSurfaceId, mounted: (() => OwnerSurface) | null): void => {
    if (mounted === null) {
      inactive.push({ id, reason: "domain_disabled" });
      return;
    }
    try {
      surfaces.push(mounted());
    } catch (err) {
      inactive.push({ id, reason: "catalog_build_failed" });
      failed.push({ id, error: err instanceof Error ? redactForLog(err, 120) : "unknown" });
    }
  };
  for (const id of flags.surfaces) {
    switch (id) {
      case "situations": {
        const situations = inputs.situations;
        build(id, situations === null ? null : () => buildSituationsSurface(situations));
        break;
      }
      case "vision": {
        const vision = inputs.vision ?? null;
        build(id, vision === null ? null : () => buildVisionSurface(vision));
        break;
      }
      case "ledger": {
        build(id, inputs.ledger === true ? buildLedgerSurface : null);
        break;
      }
      case "experience": {
        build(id, inputs.experience === true ? buildExperienceSurface : null);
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
