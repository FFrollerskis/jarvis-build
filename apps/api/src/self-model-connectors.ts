// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  CONNECTOR_REGISTRY, connectorRefGroup, listConnectorStatus,
  type ConnectorDefinition, type ConnectorStatus, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { connectorViews } from "./control-center/integration.ts";
import { modelFreezeTarget } from "./provider-pause.ts";

/**
 * JX6-09: faktaene selvdiagnosens kapabilitetsvakt (`describeConnectors`) trenger, utledet av connector-registeret og de REGISTRERTE verktøyene - med de samme stopp-reglene som
 * ToolGateway/ModelGateway håndhever: frys på connector-id eller verktøy-id (modellleverandører: `model:<id>`), og tilbakekall av en hvilken som helst ref i connectorens
 * credential-gruppe (modellleverandører: kun egne refs). Ren lesing: ingen nettverkskall utover `listConnectorStatus` sitt tilstedeværelsessjekk, og aldri noen verdi.
 */
export interface SelfModelConnector {
  id: string;
  configured: boolean;
  health: { state: string } | null;
  built: boolean;
  /** false når ingen registrert handling hører til tilkoblingen i denne installasjonen (modellleverandører bruker ModelGateway, ikke verktøy). */
  active: boolean;
  freeze_targets: readonly string[];
  revoke_refs: readonly string[];
}

export function annotateConnectorFacts(
  statuses: readonly ConnectorStatus[],
  tools: readonly ToolDefinition[],
  registry: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY
): SelfModelConnector[] {
  const views = new Map(connectorViews(registry, tools, new Map()).map((v) => [v.def.id, v]));
  return statuses.map((s): SelfModelConnector => {
    const view = views.get(s.id);
    // En id registeret ikke kjenner påstås aldri bygget eller aktiv (fail-closed).
    if (!view) return { id: s.id, configured: s.configured, health: s.health, built: false, active: false, freeze_targets: [s.id], revoke_refs: [] };
    const model = view.def.category === "model_provider";
    return {
      id: s.id, configured: s.configured, health: s.health,
      built: view.built,
      active: model || view.tool_ids.length > 0,
      freeze_targets: model ? [modelFreezeTarget(s.id)] : [...new Set([s.id, ...view.tool_ids])],
      revoke_refs: model ? [...view.def.credential_refs] : [...new Set(view.def.credential_refs.flatMap((r) => connectorRefGroup(r, registry)))]
    };
  });
}

export async function selfModelConnectorStatus(gateway: Pick<ToolGateway, "hasSecret" | "health" | "list">): Promise<SelfModelConnector[]> {
  return annotateConnectorFacts(await listConnectorStatus(gateway), gateway.list());
}
