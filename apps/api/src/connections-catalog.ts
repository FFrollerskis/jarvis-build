import { buildConnectorCatalog, type ConnectorCatalog, type ConnectorCatalogEntry } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { CONNECTOR_REGISTRY, type ConnectorDefinition } from "@jarvis/tool-gateway";

/**
 * WP-MC6a (K4, A1): connector-katalogen tilkoblingsregisteret og Tool Gateway slår opp i, bygget av det EKSISTERENDE connector-registeret (`CONNECTOR_REGISTRY`; ingen ny liste å holde i takt). For hver connector:
 *  - `credential_refs` = de påkrevde OG valgfrie navnene (aldri verdier): et kall hvis LØSTE credential-referanse står her hører til connectoren;
 *  - `tool_ids` = connectorens id og verktøy-id-en live-testen bruker (`live_test.tool_id`): skiller connectorer som deler en ref (kalender/disk deler `JARVIS_GOOGLE_TOKEN`) og kobler ventende bekreftelser til connectoren.
 * Den interne markøren (`BUSINESS_INTERNAL_CREDENTIAL_REF`) har ingen leverandør-secret og treffer aldri en tilkobling.
 * Rent data (ingen database, ingen leverandørkall): bygges ÉN gang ved oppstart og av CLI-en.
 */
export function connectorCatalogEntries(registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): ConnectorCatalogEntry[] {
  return registry.map((connector) => ({
    id: connector.id,
    category: connector.category,
    credential_refs: [...new Set([...connector.credential_refs, ...(connector.optional_credential_refs ?? [])])],
    tool_ids: [...new Set([connector.id, ...(connector.live_test !== undefined ? [connector.live_test.tool_id] : [])])]
  }));
}

export function connectorCatalogFromRegistry(registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY): ConnectorCatalog {
  return buildConnectorCatalog(connectorCatalogEntries(registry), [BUSINESS_INTERNAL_CREDENTIAL_REF]);
}
