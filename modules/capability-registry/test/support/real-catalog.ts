import type { CapabilityCatalogPort, CatalogEntry, CatalogGap } from "@jarvis/contracts";
import { FULL_MANIFESTS, claimedDefinitions, isUnknown, productionConnectorDefinitions } from "@jarvis/connector-sdk";
import { CONNECTOR_REGISTRY, buildToolManifest, type ToolManifest } from "@jarvis/tool-gateway";

/**
 * WP-EV18 K8: ADAPTEREN som leser de EKTE registrene og gir registeret en katalog som DATA. Modulen (`src/`) importerer INGEN av registrene; adapteren bor her (test/support) fordi koblingen til produksjonen (apps/api) er
 * EV18c. Når den kobles, flytter denne logikken dit uendret.
 *   - verktøy: `buildToolManifest(productionConnectorDefinitions())` (`ToolManifestEntry`: risiko, effekt, nettverksmål, sensitivitet, step-up);
 *   - `source`: `connector_sdk` når handlingen tilhører en connector i `CONNECTOR_REGISTRY` (samme regel som SDK-et bruker), ellers `tool_manifest`;
 *   - D-41-gap: `d41_audit.gaps` i de håndskrevne SDK-manifestene (`FULL_MANIFESTS`); et manifest med `d41_audit` som `Unknown` bidrar ikke med gap (kan ikke leses).
 */
export function realToolManifest(): ToolManifest {
  return buildToolManifest(productionConnectorDefinitions());
}

export function realCatalogEntries(manifest: ToolManifest = realToolManifest()): CatalogEntry[] {
  const claimed = new Set<string>();
  for (const defs of claimedDefinitions(CONNECTOR_REGISTRY, productionConnectorDefinitions()).values()) for (const d of defs) claimed.add(`${d.tool_id}.${d.action}`);
  return [...manifest.values()].map((e) => ({
    tool_id: e.tool_id,
    action: e.action,
    risk: e.risk,
    effect: e.effect,
    network: e.network,
    sensitivity: e.sensitivity,
    step_up_required: e.step_up_required,
    source: claimed.has(`${e.tool_id}.${e.action}`) ? ("connector_sdk" as const) : ("tool_manifest" as const)
  }));
}

export function realCatalogGaps(): CatalogGap[] {
  const out: CatalogGap[] = [];
  for (const m of FULL_MANIFESTS) {
    const audit = m.d41_audit;
    if (audit === undefined || isUnknown(audit)) continue;
    for (const g of audit.gaps) out.push({ connector_id: m.identity.id, capability: g.capability, status: g.status, reason: g.reason });
  }
  return out;
}

export class RealCatalog implements CapabilityCatalogPort {
  async entries(): Promise<readonly CatalogEntry[]> {
    return realCatalogEntries();
  }

  async gaps(): Promise<readonly CatalogGap[]> {
    return realCatalogGaps();
  }
}
