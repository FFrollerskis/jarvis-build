// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { CapabilityClass } from "@jarvis/contracts";
import { claimedDefinitions, productionConnectorDefinitions } from "@jarvis/connector-sdk";
import type { ConnectorCapability, ConnectorCapabilityCatalog } from "@jarvis/empire-runtime";
import { CONNECTOR_REGISTRY, type ConnectorDefinition } from "@jarvis/tool-gateway";

/**
 * WP-MCE1: hva hver connector MAKSIMALT kan (høyeste capability-klasse blant produksjonsverktøyene den eier) og registerkategorien, avledet av det EKSISTERENDE connector-registeret og verktøydefinisjonene (ingen egen liste å holde i takt).
 * Deterministisk og uten miljø, database eller leverandørkall: api og CLI får samme svar. En connector uten egne produksjonsverktøy har klasse «none» (f.eks. modellleverandørene).
 */
export function empireConnectorCatalog(registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): ConnectorCapabilityCatalog {
  const claimed = claimedDefinitions(registry, productionConnectorDefinitions());
  const order: Readonly<Record<"none" | CapabilityClass, number>> = { none: 0, A: 1, B: 2, C: 3, D: 4 };
  const catalog = new Map<string, ConnectorCapability>();
  for (const connector of registry) {
    let max: "none" | CapabilityClass = "none";
    for (const definition of claimed.get(connector.id) ?? []) {
      if (order[definition.capability_class] > order[max]) max = definition.capability_class;
    }
    catalog.set(connector.id, { category: connector.category, max_class: max });
  }
  return catalog;
}
