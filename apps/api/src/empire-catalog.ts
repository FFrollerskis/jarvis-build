// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { PROVIDER_CREDENTIAL_REFS, connectorIdsForCredentialRef } from "@jarvis/comms";
import type { CapabilityClass } from "@jarvis/contracts";
import { claimedDefinitions, productionConnectorDefinitions } from "@jarvis/connector-sdk";
import type { ConnectorCapability, ConnectorCapabilityCatalog } from "@jarvis/empire-runtime";
import { CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, financeConnectorIdsForCredentialRef, type ConnectorDefinition } from "@jarvis/tool-gateway";

/**
 * Connectorer klasse D-verktøy kan nå UTEN å eie dem i connector-registeret: comms, telefoni og finans velger leverandøren ved kjøring og oppgir connector-id-en med `connector_ids_for` (sende og slette melding, ringe, betale).
 * Strengeste valg: klasse D også når verktøyene er av, så svaret er det samme i api og CLI uansett miljø. Drifttesten `wpmce1-catalog` lister alle slike verktøy og feller en mangel.
 */
export function classDReachableConnectorIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const ref of Object.values(PROVIDER_CREDENTIAL_REFS)) for (const id of connectorIdsForCredentialRef(ref)) ids.add(id);
  for (const ref of Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS)) for (const id of financeConnectorIdsForCredentialRef(ref)) ids.add(id);
  return ids;
}

/**
 * WP-MCE1: hva hver connector MAKSIMALT kan (høyeste capability-klasse blant produksjonsverktøyene den eier, og klasse D når et klasse D-verktøy kan nå den) og registerkategorien, avledet av det EKSISTERENDE connector-registeret og
 * verktøydefinisjonene. Deterministisk og uten miljø, database eller leverandørkall: api og CLI får samme svar. En connector uten egne produksjonsverktøy har klasse «none» (f.eks. modellleverandørene).
 */
export function empireConnectorCatalog(registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): ConnectorCapabilityCatalog {
  const claimed = claimedDefinitions(registry, productionConnectorDefinitions());
  const reachable = classDReachableConnectorIds();
  const order: Readonly<Record<"none" | CapabilityClass, number>> = { none: 0, A: 1, B: 2, C: 3, D: 4 };
  const catalog = new Map<string, ConnectorCapability>();
  for (const connector of registry) {
    let max: "none" | CapabilityClass = reachable.has(connector.id) ? "D" : "none";
    for (const definition of claimed.get(connector.id) ?? []) {
      if (order[definition.capability_class] > order[max]) max = definition.capability_class;
    }
    catalog.set(connector.id, { category: connector.category, max_class: max });
  }
  return catalog;
}
