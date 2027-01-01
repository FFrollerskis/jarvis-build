// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  CONNECTOR_REGISTRY, connectorRefGroup, listConnectorStatus,
  type ConnectorDefinition, type ConnectorStatus, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import type { ConnectorSource } from "@jarvis/executive";
import { connectorViews } from "./control-center/integration.ts";
import { modelFreezeTarget } from "./provider-pause.ts";

/**
 * JX6-09: faktaene kapabilitetsvakten og statusverktøyene trenger, utledet av connector-registeret og de REGISTRERTE verktøyene. Dommen (hva som er stanset) tas av `connectorOwnerStop`
 * med gatewayens egen regel; her hentes bare hvilke handlinger, id-er og refs som hører til hver tilkobling. Ren lesing: ingen nettverkskall utover `listConnectorStatus` sitt
 * tilstedeværelsessjekk, og aldri noen verdi.
 */
export function annotateConnectorFacts(
  statuses: readonly ConnectorStatus[],
  tools: readonly ToolDefinition[],
  registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY
): ConnectorSource[] {
  const views = new Map(connectorViews(registry, tools, new Map()).map((v) => [v.def.id, v]));
  const byKey = new Map(tools.map((d) => [`${d.tool_id}.${d.action}`, d]));
  return statuses.map((s): ConnectorSource => {
    const view = views.get(s.id);
    // En id registeret ikke kjenner påstås aldri bygget eller aktiv (fail-closed).
    if (!view) return { id: s.id, configured: s.configured, health: s.health, built: false, active: false, model_provider: false, freeze_targets: [s.id], revoke_refs: [], actions: [] };
    const model = view.def.category === "model_provider";
    return {
      id: s.id, configured: s.configured, health: s.health,
      built: view.built,
      active: model || view.tool_ids.length > 0,
      model_provider: model,
      freeze_targets: model ? [modelFreezeTarget(s.id)] : [...new Set([s.id, ...view.tool_ids])],
      revoke_refs: model ? [...view.def.credential_refs] : [...new Set(view.def.credential_refs.flatMap((r) => connectorRefGroup(r, registry)))],
      actions: model ? [] : view.action_keys.flatMap((key) => byKey.get(key) ?? [])
    };
  });
}

export async function selfModelConnectorStatus(gateway: Pick<ToolGateway, "hasSecret" | "health" | "list">): Promise<ConnectorSource[]> {
  return annotateConnectorFacts(await listConnectorStatus(gateway), gateway.list());
}
